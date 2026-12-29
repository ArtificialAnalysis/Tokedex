// The only transport an operator-declared model may use. Each operator client
// gets its own undici Agent whose connector resolves the host itself and
// checks every answer before the socket connects, so DNS cannot be rebound
// between validation and connection. Nothing here touches the global
// dispatcher that Node's own fetch uses.

import { isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { classifyAddress, guardedLookup, type LookupResolver } from '@tokedex/core/internal/guarded-lookup';
import { admitsDestination, OperatorOriginError, type OperatorOrigin, type OperatorOriginPolicy } from './address-policy.js';
import { OPERATOR_HOP_HEADER, outboundHops, outboundSession } from './hops.js';

export interface OperatorEgressLimits {
  readonly connectTimeoutMs: number;
  readonly headersTimeoutMs: number;
  readonly bodyTimeoutMs: number;
  readonly maxResponseBytes: number;
  readonly connectionsPerOrigin: number;
}

export const DEFAULT_OPERATOR_EGRESS_LIMITS: OperatorEgressLimits = Object.freeze({
  connectTimeoutMs: 10_000,
  headersTimeoutMs: 300_000,
  bodyTimeoutMs: 300_000,
  maxResponseBytes: 32 * 1024 * 1024,
  connectionsPerOrigin: 16,
});

export interface GuardedLookupOptions {
  readonly origin: OperatorOrigin;
  readonly policy: OperatorOriginPolicy;
  /** Ports this gateway listens on; a local address on one of them is the gateway itself. */
  readonly selfPorts?: readonly number[];
  readonly resolve?: LookupResolver;
}

function refusal(address: string, reason: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new OperatorOriginError(`operator origin resolved to ${address}, which ${reason}`);
  error.code = 'EOPERATORORIGIN';
  return error;
}

/** The guarded `lookup` an operator origin connects through: every answered address must be one its policy admits. */
export function createGuardedLookup(options: GuardedLookupOptions): LookupFunction {
  const selfPort = options.selfPorts?.includes(options.origin.port) === true;
  return guardedLookup((hostname, addresses) => {
    if (addresses.length === 0) return refusal(hostname, 'has no addresses');
    for (const { address } of addresses) {
      const addressClass = classifyAddress(address);
      const refused = admitsDestination(addressClass, options.origin.scheme, options.policy);
      if (refused !== undefined) return refusal(address, refused);
      if (selfPort && addressClass !== 'public') return refusal(address, 'is this gateway');
    }
    return undefined;
  }, options.resolve);
}

export interface OperatorFetchOptions extends GuardedLookupOptions {
  readonly limits?: OperatorEgressLimits;
  /** The declaration's fixed headers; they replace the transport's defaults, such as its user agent. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The header the request's session ID is sent in. */
  readonly sessionHeader?: string;
}

export interface OperatorFetch {
  readonly fetch: typeof fetch;
  close(): Promise<void>;
}

/**
 * The fetch an operator client posts through. It refuses any URL outside the
 * validated base URL, never follows a redirect, and connects only through the
 * guarded lookup.
 */
export function createOperatorFetch(options: OperatorFetchOptions): OperatorFetch {
  const limits = options.limits ?? DEFAULT_OPERATOR_EGRESS_LIMITS;
  const { origin } = options;
  if (isIP(origin.hostname) !== 0) {
    // net.connect skips lookup for an IP literal, so it is judged here.
    const addressClass = classifyAddress(origin.hostname);
    const refused = admitsDestination(addressClass, origin.scheme, options.policy);
    if (refused !== undefined) throw new OperatorOriginError(`operator origin ${refused}`);
    if (options.selfPorts?.includes(origin.port) === true && addressClass !== 'public') {
      throw new OperatorOriginError('operator origin is this gateway');
    }
  }
  const dispatcher = new Agent({
    connect: { lookup: createGuardedLookup(options), timeout: limits.connectTimeoutMs },
    headersTimeout: limits.headersTimeoutMs,
    bodyTimeout: limits.bodyTimeoutMs,
    maxResponseSize: limits.maxResponseBytes,
    connections: limits.connectionsPerOrigin,
  });
  const prefix = `${new URL(origin.baseUrl).href.replace(/\/$/u, '')}/`;
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) throw new OperatorOriginError('operator egress accepts a URL, not a Request');
    let url: string;
    try {
      url = new URL(String(input)).href;
    } catch {
      throw new OperatorOriginError('operator egress needs an absolute URL');
    }
    if (!url.startsWith(prefix)) throw new OperatorOriginError('operator egress is limited to its declared base URL');
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
    if (options.sessionHeader !== undefined) headers.set(options.sessionHeader, await outboundSession());
    headers.set(OPERATOR_HOP_HEADER, String(outboundHops()));
    const response = await undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      headers: Object.fromEntries(headers.entries()),
      redirect: 'manual',
      dispatcher,
    });
    return response as unknown as Response;
  };
  return { fetch: guarded, close: () => dispatcher.close() };
}
