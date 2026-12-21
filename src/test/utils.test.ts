import { expect } from "chai";
import { describe, it } from "mocha";

import {
  addTimestampToMessage,
  extractSnowflakeId,
  generateSnowflakeIdAtTime,
} from "../utils/snowflake";
import { getIdentifierFromPath } from "../viewer/path-parsing";

describe("snowflake utilities", () => {
  it("generates and extracts timestamps consistently", () => {
    const date = new Date("2026-01-02T03:04:05.000Z");
    const id = generateSnowflakeIdAtTime(date);
    const extracted = extractSnowflakeId(id);

    expect(extracted.timestamp).to.equal(date.getTime());
    expect(id).to.match(/^\d+$/);
  });

  it("uses the 14-digit layout before 2025-01-02, sorted below current ids", () => {
    const times = [
      new Date(0),
      new Date("2023-11-18T02:58:19.326Z"),
      new Date("2025-01-01T23:59:59.999Z"),
      new Date("2025-01-02T00:00:00.000Z"),
    ];
    const ids = times.map((t) => generateSnowflakeIdAtTime(t));
    ids.forEach((id, i) => expect(extractSnowflakeId(id).timestamp).to.equal(times[i].getTime()));
    expect(ids.slice(0, 3).every((id) => id.length === 14)).to.equal(true);
    expect(ids[3].length).to.be.greaterThan(14);
    for (let i = 1; i < ids.length; i++) {
      expect(BigInt(ids[i - 1]) < BigInt(ids[i])).to.equal(true);
    }
    // Ids are unsigned, so anything before 1970 clamps to the oldest one.
    expect(generateSnowflakeIdAtTime(new Date(-1000))).to.equal(ids[0]);
  });

  it("rejects an invalid time rather than emitting a garbage id", () => {
    expect(() => generateSnowflakeIdAtTime(new Date("nonsense"))).to.throw(
      TypeError,
    );
  });

  it("adds an epoch-ms timestamp to messages", () => {
    const date = new Date("2026-01-02T03:04:05.000Z");
    const id = generateSnowflakeIdAtTime(date);

    const message = addTimestampToMessage({
      id,
      author_id: "user",
      channel: { agent_id: "agent", name: "channel" },
      data: {},
      attachments: [],
    });

    expect(message.timestamp).to.equal(date.getTime());
  });
});

describe("path parsing", () => {
  it("parses agent-only paths", () => {
    expect(getIdentifierFromPath("agent-1", new URLSearchParams())).to.deep.equal({
      identifier: {
        agentId: "agent-1",
        channelName: undefined,
      },
    });
  });

  it("parses channel paths with aggregate tails", () => {
    expect(
      getIdentifierFromPath("/agent-1/channel-1/path/to/value", new URLSearchParams()),
    ).to.deep.equal({
      identifier: {
        agentId: "agent-1",
        channelName: "channel-1",
      },
      aggregatePath: "path/to/value",
    });
  });

  it("returns an empty identifier for an empty path", () => {
    expect(getIdentifierFromPath("/", new URLSearchParams())).to.deep.equal({
      identifier: {
        agentId: undefined,
        channelName: undefined,
      },
    });
  });
});
