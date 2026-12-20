import type { ChannelRef } from "../types/common.js";
import type { GatewayProvenanceHook } from "./gateway-client.js";

// Only SDK subscriptions on an unwrapped, concrete gateway may use a
// stable key until exposed. Preserve the input objects of other transports.
const gateways = new WeakMap<
  object,
  { unwrapped: (gateway: object) => boolean; refs: WeakSet<ChannelRef> }
>();
const stampers = new WeakSet<GatewayProvenanceHook>();

export function registerGateway(gateway: object, unwrapped: (gateway: object) => boolean) {
  gateways.set(gateway, { unwrapped, refs: new WeakSet() });
}

export function subscriptionInput(gateway: object, ref: ChannelRef): ChannelRef {
  const owner = gateways.get(gateway);
  if (!owner?.unwrapped(gateway)) return ref;
  const { agent_id, name } = ref;
  if (typeof agent_id !== "string" || typeof name !== "string") return ref;
  // Callers create this plain object just for this registration.
  owner.refs.add(ref);
  return ref;
}

export function claimInput(gateway: object, ref: ChannelRef) {
  return gateways.get(gateway)?.refs.delete(ref) ?? false;
}

export function sdkStamper(fn: GatewayProvenanceHook): GatewayProvenanceHook {
  stampers.add(fn);
  return fn;
}

export function isSdkStamper(fn: GatewayProvenanceHook) {
  return stampers.has(fn);
}
