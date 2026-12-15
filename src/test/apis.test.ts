import { expect } from "chai";
import { describe, it } from "mocha";

import { AgentsApi, segmentsByAgent, segmentsFor } from "../apis/agents-api";
import { AggregatesApi } from "../apis/aggregates-api";
import { AlarmsApi } from "../apis/alarms-api";
import { ChannelsApi } from "../apis/channels-api";
import { ConnectionsApi } from "../apis/connections-api";
import { MessagesApi } from "../apis/messages-api";
import { NotificationsApi } from "../apis/notifications-api";
import { PermissionsApi } from "../apis/permissions-api";
import { ProcessorsApi } from "../apis/processors-api";
import { TurnApi } from "../apis/turn-api";
import { RestClient } from "../http/rest-client";
import { generateSnowflakeIdAtTime } from "../utils/snowflake";
import { createBlobResponse, createFetchMock, createJsonResponse } from "./helpers";

function setupRest(responseFactory?: Parameters<typeof createFetchMock>[0]) {
  const fetchMock = createFetchMock(responseFactory);
  const rest = new RestClient({
    dataRestUrl: "https://api.example.com",
    controlApiUrl: "https://control.example.com",
    dataWssUrl: "wss://ws.example.com",
    fetchImpl: fetchMock as typeof fetch,
  });
  return { rest, fetchMock };
}

describe("API clients", () => {
  it("gets one agent with its organisation", async () => {
    const { rest, fetchMock } = setupRest(() =>
      createJsonResponse({ id: "a1", organisation_id: "o1", name: "pump", display_name: "Pump", archived: false }),
    );
    const agent = await new AgentsApi(rest).getAgent("a1");
    expect(fetchMock.getCall(0).args[0]).to.equal("https://api.example.com/agents/a1");
    expect(agent.organisation_id).to.equal("o1");
  });

  it("creates a short API key only when asked", async () => {
    const { rest, fetchMock } = setupRest(() =>
      createJsonResponse({ id: "k1", agent_id: "a1", kind: "api_key", name: "FTP", short: true, key: "Ab3xK9mQ2pLw" }),
    );
    const agents = new AgentsApi(rest);
    const created = await agents.createApiKey("a1", "FTP", { short: true });
    expect(fetchMock.getCall(0).args[0]).to.equal("https://api.example.com/agents/a1/credentials");
    expect(JSON.parse(fetchMock.getCall(0).args[1].body)).to.include({ kind: "api_key", short: true });
    expect(created.short).to.equal(true);

    await agents.createApiKey("a1", "FTP");
    expect(JSON.parse(fetchMock.getCall(1).args[1].body)).to.not.have.property("short");
  });

  it("covers agents batch methods", async () => {
    const id = generateSnowflakeIdAtTime(new Date("2026-01-01T00:00:00Z"));
    const { rest, fetchMock } = setupRest((url) => {
      if (url.includes("/messages")) {
        return createJsonResponse({
          results: [
            {
              id,
              author_id: "u",
              channel: { agent_id: "a1", name: "c1" },
              data: {},
              attachments: [],
            },
          ],
          count: 1,
        });
      }
      return createJsonResponse({
        results: [{ agent_id: "a1", data: {}, attachments: [] }],
        count: 1,
      });
    });
    const api = new AgentsApi(rest);

    const messages = await api.getMultiAgentMessages("c1", {
      agent_id: ["a1", "a2"],
      limit: 5,
    });
    const aggregates = await api.getMultiAgentAggregates("c1", {
      agent_id: ["a1"],
    });

    expect(messages.results[0].timestamp).to.be.greaterThan(0);
    expect(aggregates.results).to.have.length(1);
    expect(fetchMock.getCall(0).args[0]).to.equal(
      "https://api.example.com/agents/channels/c1/messages?agent_id=a1&agent_id=a2&limit=5",
    );
    expect(fetchMock.getCall(1).args[0]).to.equal(
      "https://api.example.com/agents/channels/c1/aggregates?agent_id=a1",
    );
  });

  it("chunks getMultiAgentAggregates over the per-request agent cap", async () => {
    const { rest, fetchMock } = setupRest((url) => {
      const ids = [...new URL(url).searchParams.getAll("agent_id")];
      return createJsonResponse({
        results: ids.map((id) => ({ agent_id: id, data: {}, attachments: [] })),
        count: ids.length,
      });
    });
    const api = new AgentsApi(rest);

    // 600 agents → 3 chunks of 250/250/100.
    const agentIds = Array.from({ length: 600 }, (_, i) => `a${i}`);
    const aggregates = await api.getMultiAgentAggregates("c1", {
      agent_id: agentIds,
    });

    expect(fetchMock.callCount).to.equal(3);
    expect(aggregates.results).to.have.length(600);
    expect(aggregates.count).to.equal(600);
    // Every agent is represented exactly once across the merged chunks.
    const returnedIds = aggregates.results.map((r) => r.agent_id).sort();
    expect(returnedIds).to.deep.equal([...agentIds].sort());
  });

  it("fetches connection history, pages a chunk by cursor and merges chunks", async () => {
    const { rest, fetchMock } = setupRest((url) => {
      const params = new URL(url).searchParams;
      const ids = [...params.getAll("agent_id")];
      const cursor = params.get("cursor");
      // The window does not move while paging, so every page says the same
      // of the agents.
      const agents = ids.map((id) => ({
        id,
        state_at_start: "Online",
        state_at_end: "Offline",
        uptime: 1,
        truncated: false,
      }));
      // Each chunk has one event per agent at t=2h, and a second page (t=1h
      // for its first agent) when there is more than one agent in it.
      const events = cursor
        ? [{ t: 3_600_000, agent_id: ids[0], state: "Sleeping" }]
        : ids.map((id) => ({ t: 7_200_000, agent_id: id, state: "Offline" }));
      return createJsonResponse({
        start: 0,
        end: 10_800_000,
        agents,
        events,
        count: events.length,
        next: !cursor && ids.length > 1 ? "72000" : null,
      });
    });
    const api = new AgentsApi(rest);

    // One page: the response is passed through, cursor and all.
    const one = await api.getMultiAgentConnectionHistory({ agent_id: ["a1"], after: "1", min_gap_ms: 0 });
    expect(one.events).to.have.length(1);
    expect(one.next).to.equal(null);
    expect(fetchMock.getCall(0).args[0]).to.equal(
      "https://api.example.com/agents/connection_history?agent_id=a1&after=1&min_gap_ms=0",
    );
    const second = await api.getMultiAgentConnectionHistory({ agent_id: ["a1", "a2"], after: "1", cursor: "72000" });
    expect(second.events.map((e) => e.t)).to.deep.equal([3_600_000]);
    expect(fetchMock.getCall(1).args[0]).to.equal(
      "https://api.example.com/agents/connection_history?agent_id=a1&agent_id=a2&after=1&cursor=72000",
    );

    // Two pages: the second request carries the cursor and the same window.
    const paged = await api.getAllConnectionHistory({ agent_id: ["a1", "a2"], after: "1" });
    expect(fetchMock.callCount).to.equal(4);
    expect(fetchMock.getCall(2).args[0]).to.equal(
      "https://api.example.com/agents/connection_history?agent_id=a1&agent_id=a2&limit=5000&after=1",
    );
    expect(fetchMock.getCall(3).args[0]).to.equal(
      "https://api.example.com/agents/connection_history?agent_id=a1&agent_id=a2&limit=5000&after=1&cursor=72000",
    );
    expect(paged.events.map((e) => e.t)).to.deep.equal([7_200_000, 7_200_000, 3_600_000]);
    expect(paged.count).to.equal(3);
    expect(paged.next).to.equal(null);
    expect(paged.agents.map((a) => a.id)).to.deep.equal(["a1", "a2"]);
    expect(paged.end).to.equal(10_800_000);

    // 300 agents → 2 chunks, each paged; events are merged newest first.
    const agentIds = Array.from({ length: 300 }, (_, i) => `b${String(i).padStart(3, "0")}`);
    const big = await api.getAllConnectionHistory({ agent_id: agentIds, after: "1" });
    expect(big.agents).to.have.length(300);
    expect(big.events).to.have.length(302);
    expect(big.events[0].t).to.equal(7_200_000);
    expect(big.events.slice(-2).map((e) => e.agent_id)).to.deep.equal(["b000", "b250"]);
    expect(big.next).to.equal(null);

    // One page cannot span chunks: a wider fleet is `getAllConnectionHistory`'s.
    const calls = fetchMock.callCount;
    let thrown: unknown;
    try {
      await api.getMultiAgentConnectionHistory({ agent_id: agentIds });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(RangeError);
    expect(fetchMock.callCount).to.equal(calls);
  });

  it("holds an unbounded connection-history window still while it pages", async () => {
    const { rest, fetchMock } = setupRest((url) => {
      const cursor = new URL(url).searchParams.get("cursor");
      const events = [{ t: cursor ? 1_000 : 2_000, agent_id: "a1", state: "Offline" }];
      return createJsonResponse({ start: 0, end: 3_000, agents: [], events, count: 1, next: cursor ? null : "9" });
    });
    const api = new AgentsApi(rest);
    const started = Date.now();
    await api.getAllConnectionHistory({ agent_id: ["a1"], cursor: "ignored" });
    const [first, second] = [0, 1].map((i) => new URL(fetchMock.getCall(i).args[0] as string).searchParams);
    // "Now" is taken once, here, rather than afresh by the server per page.
    const before = first.get("before");
    expect(before).to.be.a("string");
    expect(Number((BigInt(before as string) >> 22n) + 1735689600000n)).to.be.within(started, Date.now());
    expect(second.get("before")).to.equal(before);
    expect(first.get("after")).to.equal(null);
    // The read starts at the newest event whatever cursor the caller passed.
    expect(first.get("cursor")).to.equal(null);
    expect(second.get("cursor")).to.equal("9");
  });

  it("throws rather than return part of a connection history that never drains", async () => {
    const { rest, fetchMock } = setupRest(() =>
      createJsonResponse({ start: 0, end: 3_000, agents: [], events: [], count: 0, next: "9" }),
    );
    const api = new AgentsApi(rest);
    let thrown: unknown;
    try {
      await api.getAllConnectionHistory({ agent_id: ["a1"], after: "1" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(Error);
    expect((thrown as Error).message).to.include("50 pages");
    expect(fetchMock.callCount).to.equal(50);
  });

  it("derives agents' segments from their start state and events", async () => {
    const history = {
      start: 0,
      end: 4_000,
      agents: [
        { id: "a", state_at_start: "Online" as const, state_at_end: "Online" as const, uptime: 0.5, truncated: false },
        { id: "b", state_at_start: "Offline" as const, state_at_end: "Offline" as const, uptime: 0, truncated: false },
      ],
      events: [
        { t: 3_000, agent_id: "a", state: "Online" as const },
        { t: 1_000, agent_id: "a", state: "Offline" as const },
        { t: 2_000, agent_id: "other", state: "Offline" as const },
      ],
      count: 3,
      next: null as string | null,
    };
    const a = [
      { start: 0, end: 1_000, state: "Online" },
      { start: 1_000, end: 3_000, state: "Offline" },
      { start: 3_000, end: 4_000, state: "Online" },
    ];
    expect(segmentsFor(history, "a")).to.deep.equal(a);
    expect(segmentsFor(history, "missing")).to.deep.equal([]);
    // Every agent in one pass; events for an agent not listed are left out.
    expect(segmentsByAgent(history)).to.deep.equal({
      a,
      b: [{ start: 0, end: 4_000, state: "Offline" }],
    });
    // One page of a timeline has no older events to build segments on.
    const page = { ...history, next: "9" };
    expect(() => segmentsFor(page, "a")).to.throw("whole timeline");
    expect(() => segmentsByAgent(page)).to.throw("whole timeline");
  });

  it("fetches message counts and sums chunk totals by day", async () => {
    const { rest, fetchMock } = setupRest((url) => {
      const ids = [...new URL(url).searchParams.getAll("agent_id")];
      return createJsonResponse({
        start: 0,
        end: 172_800_000,
        agents: ids.map((id) => ({ id, days: [{ start: 0, count: 2 }] })),
        totals: [
          { start: 0, count: ids.length * 2 },
          { start: 86_400_000, count: ids.length },
        ],
      });
    });
    const api = new AgentsApi(rest);

    const small = await api.getMultiAgentMessageCounts("tag_values", { agent_id: ["a1"], before: "9" });
    expect(small.totals).to.deep.equal([
      { start: 0, count: 2 },
      { start: 86_400_000, count: 1 },
    ]);
    expect(fetchMock.getCall(0).args[0]).to.equal(
      "https://api.example.com/agents/channels/tag_values/messages/counts?agent_id=a1&before=9",
    );

    const agentIds = Array.from({ length: 300 }, (_, i) => `b${i}`);
    const big = await api.getMultiAgentMessageCounts("tag_values", { agent_id: agentIds });
    expect(big.agents).to.have.length(300);
    expect(big.totals).to.deep.equal([
      { start: 0, count: 600 },
      { start: 86_400_000, count: 300 },
    ]);
  });

  it("chunks getMultiAgentMessages over the per-request agent cap", async () => {
    const baseTs = new Date("2026-01-01T00:00:00Z");
    const { rest, fetchMock } = setupRest((url) => {
      const ids = [...new URL(url).searchParams.getAll("agent_id")];
      return createJsonResponse({
        results: ids.map((id, i) => ({
          id: generateSnowflakeIdAtTime(new Date(baseTs.getTime() + i)),
          author_id: "u",
          channel: { agent_id: id, name: "c1" },
          data: {},
          attachments: [],
        })),
        count: ids.length,
      });
    });
    const api = new AgentsApi(rest);

    // 600 agents → 3 chunks of 250/250/100.
    const agentIds = Array.from({ length: 600 }, (_, i) => `a${i}`);
    const messages = await api.getMultiAgentMessages("c1", {
      agent_id: agentIds,
      agent_message_limit: 50,
    });

    expect(fetchMock.callCount).to.equal(3);
    expect(messages.results).to.have.length(600);
    expect(messages.count).to.equal(600);
    const returnedIds = messages.results
      .map((m) => m.channel.agent_id)
      .sort();
    expect(returnedIds).to.deep.equal([...agentIds].sort());
    // Per-request param survives chunking.
    for (let i = 0; i < 3; i++) {
      const url = fetchMock.getCall(i).args[0] as string;
      expect(url).to.include("agent_message_limit=50");
    }
  });

  it("merges next_cursors and at_limit_agent_ids across chunks", async () => {
    let call = 0;
    const cursors = [
      { "a0": "100", "a1": "200" },
      { "a250": "150" },
    ];
    const atLimit = [["a0", "a1"], ["a250"]];
    const { rest } = setupRest((url) => {
      const idx = call++;
      const ids = [...new URL(url).searchParams.getAll("agent_id")];
      return createJsonResponse({
        results: ids.map((id) => ({
          id: generateSnowflakeIdAtTime(new Date("2026-01-01T00:00:00Z")),
          author_id: "u",
          channel: { agent_id: id, name: "c1" },
          data: {},
          attachments: [],
        })),
        count: ids.length,
        next: idx === 0 ? "200" : "150",
        next_cursors: cursors[idx],
        at_limit_agent_ids: atLimit[idx],
      });
    });
    const api = new AgentsApi(rest);

    const agentIds = Array.from({ length: 300 }, (_, i) => `a${i}`);
    const messages = await api.getMultiAgentMessages("c1", {
      agent_id: agentIds,
    });

    expect(messages.next).to.equal("200"); // max across chunks
    expect(messages.next_cursors).to.deep.equal({
      a0: "100",
      a1: "200",
      a250: "150",
    });
    expect(messages.at_limit_agent_ids?.sort()).to.deep.equal([
      "a0",
      "a1",
      "a250",
    ]);
  });

  it("covers channels methods", async () => {
    const { rest, fetchMock } = setupRest(() => createJsonResponse([]));
    const api = new ChannelsApi(rest);

    await api.listChannels("a1", { include_archived: true });
    await api.getChannel("a1", "c1", { include_aggregate: true });
    await api.createChannel("a1", "c1", { is_private: true });
    await api.putChannel("a1", "c1", { is_private: false });
    await api.listDataSeries("a1", { field_name: ["temp"] });

    expect(fetchMock.getCalls().map((call) => [call.args[0], (call.args[1] as RequestInit | undefined)?.method ?? "GET"])).to.deep.equal([
      ["https://api.example.com/agents/a1/channels?include_archived=true", "GET"],
      ["https://api.example.com/agents/a1/channels/c1?include_aggregate=true", "GET"],
      ["https://api.example.com/agents/a1/channels/c1", "POST"],
      ["https://api.example.com/agents/a1/channels/c1", "PUT"],
      ["https://api.example.com/agents/a1/data_series?field_name=temp", "GET"],
    ]);
  });

  it("covers messages methods and multipart helper", async () => {
    const id = generateSnowflakeIdAtTime(new Date("2026-01-01T00:00:00Z"));
    const { rest, fetchMock } = setupRest((url) => {
      if (url.includes("/attachments/")) {
        return createBlobResponse("data");
      }
      if (url.includes("/timeseries")) {
        return createJsonResponse({ count: 1, results: [{ value: 1, message_id: id }] });
      }
      if (url.endsWith(`/messages/${id}`)) {
        return createJsonResponse({
          id,
          author_id: "u",
          channel: { agent_id: "a1", name: "c1" },
          data: {},
          attachments: [],
        });
      }
      if (url.endsWith("/messages")) {
        return createJsonResponse({
          id,
          author_id: "u",
          channel: { agent_id: "a1", name: "c1" },
          data: {},
          attachments: [],
        });
      }
      return createJsonResponse([
        {
          id,
          author_id: "u",
          channel: { agent_id: "a1", name: "c1" },
          data: {},
          attachments: [],
        },
      ]);
    });
    const api = new MessagesApi(rest);

    const list = await api.listMessages("a1", "c1", { limit: 2 });
    const posted = await api.postMessage("a1", "c1", { data: { x: 1 } });
    const series = await api.getTimeseries("a1", "c1", { field_name: ["x"] });
    const message = await api.getMessage("a1", "c1", id);
    await api.putMessage("a1", "c1", id, { data: { x: 2 } }, { suppress_response: true });
    await api.patchMessage("a1", "c1", id, { data: { x: 3 } }, { clear_attachments: true });
    await api.deleteMessage("a1", "c1", id);
    const blob = await api.getMessageAttachment("a1", "c1", id, "att-1");
    const formData = api.createMultipartPayload({ data: { x: 1 } }, [new Blob(["a"])]);

    expect(list[0].timestamp).to.be.greaterThan(0);
    expect(posted.timestamp).to.be.greaterThan(0);
    expect(series.count).to.equal(1);
    expect(message.id).to.equal(id);
    expect(await blob.text()).to.equal("data");
    expect(formData.get("json_payload")).to.equal(JSON.stringify({ data: { x: 1 } }));
    expect(formData.get("attachment-0")).to.be.instanceOf(Blob);
  });

  it("pages forward with a bare `after`: sends no `before`, keeps oldest-first", async () => {
    const older = generateSnowflakeIdAtTime(new Date("2026-01-01T00:00:00Z"));
    const newer = generateSnowflakeIdAtTime(new Date("2026-01-02T00:00:00Z"));
    // The `after`-only route returns oldest-first natively (scan_index_forward).
    const nativeAsc = [
      { id: older, author_id: "u", channel: { agent_id: "a1", name: "c1" }, data: {}, attachments: [] },
      { id: newer, author_id: "u", channel: { agent_id: "a1", name: "c1" }, data: {}, attachments: [] },
    ];
    let lastQuery: URLSearchParams | undefined;
    const { rest } = setupRest((url) => {
      if (url.endsWith("/messages") || url.includes("/messages?")) {
        lastQuery = new URL(url).searchParams;
        return createJsonResponse(nativeAsc);
      }
      return createJsonResponse([]);
    });
    const api = new MessagesApi(rest);

    // asc: server order already matches → no reversal, no `before` sent.
    const asc = await api.listMessages("a1", "c1", { after: older, limit: 5, order: "asc" });
    expect(lastQuery?.get("after")).to.equal(older);
    expect(lastQuery?.has("before"), "bare `after` must not send `before`").to.equal(false);
    expect(asc.map((m) => m.id)).to.deep.equal([older, newer]);

    // desc over the same forward route reverses the native ascending page.
    const desc = await api.listMessages("a1", "c1", { after: older, limit: 5, order: "desc" });
    expect(desc.map((m) => m.id)).to.deep.equal([newer, older]);

    // With `before` present, `after` is only a floor and both bounds are sent.
    await api.listMessages("a1", "c1", { before: newer, after: older, limit: 5, order: "asc" });
    expect(lastQuery?.get("before")).to.equal(newer);
    expect(lastQuery?.get("after")).to.equal(older);
  });

  it("covers aggregates and alarms methods", async () => {
    const { rest, fetchMock } = setupRest((url) => {
      if (url.includes("/attachments/")) {
        return createBlobResponse("agg");
      }
      if (url.includes("/alarms")) {
        return createJsonResponse({
          id: "alarm",
          name: "a",
          description: "",
          enabled: true,
          key: "x",
          operator: "gt",
          value: 1,
          state: "OK",
          expiry_mins: null,
          entered_state_ts: 1,
        });
      }
      return createJsonResponse({ data: {}, attachments: [] });
    });

    const aggregates = new AggregatesApi(rest);
    const alarms = new AlarmsApi(rest);

    await aggregates.getAggregate("a1", "c1");
    await aggregates.putAggregate("a1", "c1", { data: 1 }, { log_update: true });
    await aggregates.patchAggregate("a1", "c1", { data: 2 }, { clear_attachments: true });
    const aggregateBlob = await aggregates.getAggregateAttachment("a1", "c1", "att-1");

    await alarms.listAlarms("a1", "c1");
    await alarms.createAlarm("a1", "c1", { name: "a", key: "x", operator: "gt", value: 1 });
    await alarms.getAlarm("a1", "c1", "alarm");
    await alarms.putAlarm("a1", "c1", "alarm", { name: "a", key: "x", operator: "gt", value: 1 });
    // A rate alarm states its condition with rate_threshold/rate_window_ms and
    // must leave `value` unset.
    await alarms.createAlarm("a1", "c1", {
      name: "rising",
      key: "level",
      operator: "gt",
      rate_threshold: 0.05,
      rate_window_ms: 600_000,
      topic_name: "level-rising",
      notification_policy: "opt-in",
      messages: { alarm: { notify: true, text: "Level rising fast" } },
    });
    await alarms.patchAlarm("a1", "c1", "alarm", { enabled: false });
    await alarms.patchAlarm("a1", "c1", "alarm", { messages: { ok: { notify: false } } });
    await alarms.deleteAlarm("a1", "c1", "alarm");

    expect(await aggregateBlob.text()).to.equal("agg");
    expect(fetchMock.callCount).to.equal(12);
  });

  it("covers connections and notifications methods", async () => {
    const { rest, fetchMock } = setupRest(() => createJsonResponse({ subscriptions: [], endpoints: [], subscribers: [] }));
    const connections = new ConnectionsApi(rest);
    const notifications = new NotificationsApi(rest);

    await connections.getAgentConnections("a1");
    await connections.getAgentConnectionHistory("a1", { default_connection: true });
    await connections.getAgentSubscriptionHistory("a1", { channel: "{\"agent_id\":\"a1\",\"name\":\"c1\"}" });
    await connections.getConnection("conn");
    await connections.getChannelSubscriptions("a1", "c1");
    await connections.syncConnection("a1");

    const syncCall = fetchMock
      .getCalls()
      .find((call) => (call.args[0] as string).endsWith("/agents/a1/connection_sync"));
    expect(syncCall).to.not.equal(undefined);
    expect((syncCall!.args[1] as RequestInit).method).to.equal("POST");

    await notifications.getAgentNotifications("a1");
    await notifications.getAgentNotificationEndpoints("a1", "browser");
    await notifications.getAgentNotificationEndpointSummaries("a1");
    await notifications.createNotificationEndpoint("a1", {
      name: "browser",
      type: 3,
      extra_data: {},
      default: true,
    });
    await notifications.updateNotificationEndpoint("a1", "e1", { name: "browser-2" });
    await notifications.deleteNotificationEndpoint("a1", "e1");
    await notifications.testNotificationEndpoint("a1", "e1");
    await notifications.getAgentNotificationSubscriptions("a1", "a2");
    await notifications.createNotificationSubscription("a1", {
      subscribe_to: "a2",
      severity: 3,
      topic_filter: ["*"],
    });
    await notifications.getAgentDefaultNotificationSubscriptions("a1", "a2");
    await notifications.updateDefaultNotificationSubscription("a1", "a2", {
      severity: 5,
      topic_filter: ["^dev/alarms/default/[^/]+/triggered$"],
      topic_filter_mode: "regex",
    });
    await notifications.deleteDefaultNotificationSubscription("a1", "a2");
    await notifications.updateNotificationSubscription("a1", "s1", { severity: 4 });
    await notifications.deleteNotificationSubscription("a1", "s1");
    await notifications.getAgentNotificationSubscribers("a1");
    await notifications.updateMeWebPushEndpoint({
      old_endpoint: "old",
      endpoint: "new",
      key_p256dh: "p",
      key_auth: "a",
      expires_at: 1,
    });
    await notifications.getWebPushPublicKey();

    const summaryCall = fetchMock
      .getCalls()
      .find((call) =>
        (call.args[0] as string).endsWith("/agents/a1/notifications/endpoints/summary"),
      );
    expect(summaryCall).to.not.equal(undefined);

    const defaultPatch = fetchMock
      .getCalls()
      .find((call) =>
        (call.args[0] as string).endsWith(
          "/agents/a1/notifications/subscriptions/default/a2",
        ) && (call.args[1] as RequestInit).method === "PATCH",
      );
    expect(defaultPatch).to.not.equal(undefined);

    expect(fetchMock.callCount).to.equal(23);
  });

  it("covers permissions, processors, and turn methods", async () => {
    const { rest, fetchMock } = setupRest(() =>
      createJsonResponse({ db: { agent_id: "a1", is_superuser: false, resources: [] } }),
    );
    const permissions = new PermissionsApi(rest);
    const processors = new ProcessorsApi(rest);
    const turn = new TurnApi(rest);

    await permissions.getAgentPermission("a1");
    await permissions.getAgentPermissionDebug("a1");
    await permissions.syncPermissions({ agent_permissions: [] });

    await processors.createProcessorSchedule("a1", "sched", {
      app_key: "app",
      permissions: [],
    });
    await processors.deleteProcessorSchedule("a1", "sched");
    await processors.regenerateScheduleToken("a1", "sched");
    await processors.getScheduleInfo("sched");
    await processors.getScheduleInfoAlias("sched");
    await processors.createProcessorSubscription("a1", "sub", {
      subscription_arn: "arn",
      app_key: "app",
      permissions: [],
    });
    await processors.deleteProcessorSubscription("a1", "sub");
    await processors.getProcessorSubscriptionInfo("arn");
    await processors.getProcessorSubscriptionInfoAlias("arn");
    await processors.createIngestionEndpoint("a1", "ing", {
      lambda_arn: "arn",
      cidr_ranges: [],
      throttle_limit: 1,
      app_key: "app",
      permissions: [],
    });
    await processors.deleteIngestionEndpoint("a1", "ing");
    await processors.invokeIngestionEndpoint("a1", "ing", { hello: "world" }, { wait: true });

    await turn.createTurnToken({ role: "client", camera_name: "cam", device_id: "a1" });

    expect(fetchMock.callCount).to.equal(16);
  });
});
