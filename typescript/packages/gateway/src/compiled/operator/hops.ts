// Loop protection for operator models. A gateway serving an operator model
// may itself be the operator's upstream (directly, or through a load balancer
// in front of several gateways), so every operator egress carries a hop count
// one above the request that caused it, and a request that has already crossed
// too many gateways is refused before it is routed to an operator model.

import { AsyncLocalStorage } from 'node:async_hooks';

export const OPERATOR_HOP_HEADER = 'x-tokedex-hops';
/** The most gateways a request may already have crossed and still reach an operator model. */
export const MAX_OPERATOR_HOPS = 3;

const inbound = new AsyncLocalStorage<number>();

/** The hop count a request arrived with; absent or malformed counts as zero. */
export function inboundHops(headers: Headers): number {
  const value = headers.get(OPERATOR_HOP_HEADER);
  if (value === null || !/^\d{1,3}$/u.test(value)) return value === null ? 0 : MAX_OPERATOR_HOPS + 1;
  return Number(value);
}

/** Whether a request with this many hops may still be routed to an operator model. */
export function admitsOperatorHop(hops: number): boolean {
  return hops < MAX_OPERATOR_HOPS;
}

/** Run a request's handling with its inbound hop count in scope for operator egress. */
export function withInboundHops<Result>(hops: number, run: () => Result): Result {
  return inbound.run(hops, run);
}

/** The count operator egress sends: one above the request being served. */
export function outboundHops(): number {
  return (inbound.getStore() ?? 0) + 1;
}
