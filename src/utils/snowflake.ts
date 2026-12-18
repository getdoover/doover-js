/** Doover's snowflake epoch: 2025-01-01T00:00:00Z. */
const SNOWFLAKE_EPOCH_MS = 1735689600000;

/**
 * Messages dated before 2025-01-02 have ids `LEGACY_BASE + (unixMs << 5 | sequence)`:
 * always 14 digits, and below every current-format id.
 */
const LEGACY_BASE = 10n ** 13n;
const LEGACY_END = 10n ** 14n;
const LEGACY_BEFORE_MS = SNOWFLAKE_EPOCH_MS + 86_400_000;

/** Unix ms a snowflake id encodes, in either layout. */
export function snowflakeTimestamp(id: bigint | string): number {
  const big = BigInt(id);
  if (big >= LEGACY_BASE && big < LEGACY_END) {
    return Number((big - LEGACY_BASE) >> 5n);
  }
  return Number((big >> 22n) + BigInt(SNOWFLAKE_EPOCH_MS));
}

/**
 * Lowest snowflake id at a point in time. Ids are unsigned, so times before
 * 1970 clamp to the oldest id.
 */
export function generateSnowflakeIdAtTime(time: { valueOf(): number }) {
  const ms = time.valueOf();
  if (Number.isNaN(ms)) {
    throw new TypeError("generateSnowflakeIdAtTime received an invalid time");
  }
  const unixMs = Math.max(0, Math.floor(ms));
  if (unixMs < LEGACY_BEFORE_MS) {
    return (LEGACY_BASE + (BigInt(unixMs) << 5n)).toString();
  }
  return (BigInt(unixMs - SNOWFLAKE_EPOCH_MS) << 22n).toString();
}

export function extractSnowflakeId(id: string) {
  return {
    timestamp: snowflakeTimestamp(id),
    machineId: Number((BigInt(id) >> 12n) & 1023n),
    sequence: Number(BigInt(id) & 4095n),
  };
}

export function addTimestampToMessage<T extends { id: string }>(
  message: T,
): T & { timestamp: number } {
  const extracted = extractSnowflakeId(message.id);
  return {
    ...message,
    timestamp: extracted.timestamp,
  };
}
