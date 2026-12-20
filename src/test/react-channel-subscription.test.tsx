import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import React, { startTransition, StrictMode, Suspense, useLayoutEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import sinon from "sinon";

import { DooverClient } from "../client/doover-client";
import type { ChannelHandlers } from "../gateway/gateway-client";
import { channelAggregateQueryKey, DooverProvider, useAgentChannel, useChannelSubscription } from "../react";
import { installSessionStorageMock } from "./helpers";

function fixture() {
  installSessionStorageMock();
  const client = new DooverClient({
    dataRestUrl: "https://api.example.com",
    controlApiUrl: "https://control.example.com",
    dataWssUrl: "wss://ws.example.com",
    disableBrowserLifecycleHooks: true,
  });
  sinon.stub(client.gateway, "connect").resolves();
  const active = new Set<ChannelHandlers>();
  const attach = sinon.stub(client.gateway, "subscribeToChannel").callsFake((_channel, handlers) => {
    active.add(handlers);
    return () => { active.delete(handlers); };
  });
  function listener() {
    expect(active.size).to.equal(1);
    return [...active][0];
  }
  return { client, active, attach, listener };
}

const reading = (value: string) => ({ data: { value }, attachments: [] });
const key = (agentId: string) => channelAggregateQueryKey(agentId, "status");

describe("live channel subscriptions", () => {
  afterEach(() => {
    cleanup();
    sinon.restore();
  });

  for (const abandon of [false, true]) {
    it("keeps a frame on the committed device while a switch is " + (abandon ? "abandoned" : "pending"), async () => {
      const { client, listener, active } = fixture();
      const cache = new QueryClient();
      cache.setQueryData(key("a"), reading("first"));
      cache.setQueryData(key("b"), reading("second"));
      let attempted = false;
      let blocked = true;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      function View({ id }: { id: string }) {
        useAgentChannel(id, "status", { fetchInitial: false });
        if (id === "b" && blocked) {
          attempted = true;
          throw gate;
        }
        return <span>{id}</span>;
      }
      const app = (id: string) => (
        <StrictMode>
          <QueryClientProvider client={cache}>
            <DooverProvider client={client}>
              <Suspense fallback="loading"><View id={id} /></Suspense>
            </DooverProvider>
          </QueryClientProvider>
        </StrictMode>
      );
      const view = render(app("a"));
      const previous = listener();
      await act(async () => { startTransition(() => view.rerender(app("b"))); });
      expect(attempted).to.equal(true);
      expect(view.container.textContent).to.equal("a");
      expect(listener()).to.equal(previous);
      act(() => previous.onAggregate?.(reading("live")));
      expect(cache.getQueryData(key("b"))).to.deep.equal(reading("second"));
      expect(cache.getQueryData(key("a"))).to.deep.equal(reading("live"));
      if (abandon) view.rerender(app("a"));
      await act(async () => { blocked = false; release(); });
      const device = abandon ? "a" : "b";
      expect(view.container.textContent).to.equal(device);
      act(() => listener().onAggregate?.(reading("after")));
      expect(cache.getQueryData(key(device))).to.deep.equal(reading("after"));
      view.unmount();
      expect(active.size).to.equal(0);
      cache.clear();
    });
  }

  it("updates same-channel callbacks without resubscribing and ignores a retired listener", () => {
    const { client, attach, listener, active } = fixture();
    const calls: string[] = [];
    function View({ name, label }: { name?: string; label: string }) {
      useChannelSubscription(name ? { agentId: "a", channelName: name } : undefined, {
        onAggregate: () => calls.push(label),
        onMessage: () => calls.push(label + " message"),
        onMessageUpdate: (_message, request) => calls.push(label + " " + request),
      });
      return null;
    }
    const app = (label: string, name?: string) => (
      <DooverProvider client={client}><View name={name} label={label} /></DooverProvider>
    );
    const view = render(app("initial", "first"));
    const previous = listener();
    const message = {
      id: "1", author_id: "sender", timestamp: 100, attachments: [],
      channel: { agent_id: "a", name: "first" }, data: {},
    };
    view.rerender(app("updated", "first"));
    expect(attach.callCount).to.equal(1);
    previous.onAggregate?.(reading("live"));
    previous.onMessage?.(message);
    previous.onMessageUpdate?.(message, "changed");
    view.rerender(app("other", "second"));
    previous.onMessage?.(message);
    listener().onAggregate?.(reading("second"));
    view.rerender(app("disabled"));
    expect(active.size).to.equal(0);
    view.rerender(app("returned", "first"));
    previous.onMessageUpdate?.(message, "old");
    listener().onAggregate?.(reading("current"));
    expect(calls).to.deep.equal(["updated", "updated message", "updated changed", "other", "returned"]);
  });

  it("does not deliver a frame across a client switch before passive cleanup", () => {
    const first = fixture();
    const next = fixture();
    const calls: string[] = [];
    function View({ label }: { label: string }) {
      useChannelSubscription({ agentId: "a", channelName: "status" }, {
        onAggregate: () => calls.push(label),
      });
      useLayoutEffect(() => {
        if (label === "next") first.listener().onAggregate?.(reading("late"));
      }, [label]);
      return null;
    }
    const view = render(<DooverProvider client={first.client}><View label="first" /></DooverProvider>);
    view.rerender(<DooverProvider client={next.client}><View label="next" /></DooverProvider>);
    expect(calls).to.deep.equal([]);
    expect(first.active.size).to.equal(0);
    next.listener().onAggregate?.(reading("current"));
    expect(calls).to.deep.equal(["next"]);
  });

  it("uses the gateway that supplied the channel registration method", () => {
    const first = fixture();
    const second = fixture();
    const one = first.client.gateway;
    const two = second.client.gateway;
    let reads = 0;
    Object.defineProperty(first.client, "gateway", {
      configurable: true,
      get: () => (++reads === 1 ? one : two),
    });
    function View() {
      useChannelSubscription({ agentId: "a", channelName: "status" }, {});
      return null;
    }
    const instance = render(
      <DooverProvider client={first.client}>
        <View />
      </DooverProvider>,
    );
    expect(first.active.size).to.equal(1);
    expect(second.active.size).to.equal(0);
    instance.unmount();
    expect(first.active.size).to.equal(0);
  });
});
