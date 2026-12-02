// Where the gateway may send an identity provider's requests, and how.
//
// The providers file is the operator's, but the endpoints it leads to are
// the provider's: discovery names the token endpoint and the key set, and a
// compromised or misconfigured discovery document must not turn the gateway
// into a proxy for the cloud metadata service or the internal network. So
// every URL the gateway fetches for SSO, the issuer, the discovered token
// and JWKS endpoints and every request made to them, is checked here:
//
//   - https, or http only to a loopback host on a provider that opted in
//     (`allowInsecureHttp`, for the local Dex demo);
//   - never a metadata, link-local or unspecified (0.0.0.0/8, ::) address,
//     whatever the provider says or opted in to;
//   - never a private or loopback IP literal, unless the provider opted in
//     (`allowPrivateNetwork`, or `allowInsecureHttp` for loopback);
//   - an IPv6 literal that embeds an IPv4 address (IPv4-mapped ::ffff:0:0/96,
//     IPv4-compatible ::/96, NAT64 64:ff9b::/96) is judged as the IPv4
//     address it reaches, so no rule can be stepped around by spelling;
//   - no credentials in the URL, and no redirects followed;
//   - 5 s per request and 256 KiB per response, so a slow or bloated
//     endpoint costs a bounded amount.
//
// Names are not resolved: DNS answers are the operator's resolver's, and an
// issuer the operator named is trusted to resolve where they meant.

import { BlockList, isIP } from 'node:net';
import { ipv6Groups, isPrivateOrLoopback } from '../client-address.js';
import { isLoopbackHostname } from '../http-guards.js';

export const OIDC_REQUEST_TIMEOUT_MS = 5_000;
export const OIDC_MAX_RESPONSE_BYTES = 256 * 1024;

const METADATA_ADDRESSES: ReadonlySet<string> = new Set(['169.254.169.254', '169.254.170.2', 'fd00:ec2::254', '100.100.100.200']);
const METADATA_NAMES: ReadonlySet<string> = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal']);

/** Refused whatever a provider opted in to: link-local holds the metadata services, and "unspecified" reaches this machine. */
const NEVER = ((): BlockList => {
  const list = new BlockList();
  list.addSubnet('169.254.0.0', 16, 'ipv4');
  list.addSubnet('0.0.0.0', 8, 'ipv4');
  list.addSubnet('fe80::', 10, 'ipv6');
  list.addAddress('::', 'ipv6');
  return list;
})();

const LOOPBACK = ((): BlockList => {
  const list = new BlockList();
  list.addSubnet('127.0.0.0', 8, 'ipv4');
  list.addAddress('::1', 'ipv6');
  return list;
})();

function family(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === 4 ? 'ipv4' : 'ipv6';
}

/**
 * The address an IP literal reaches: the IPv4 address an IPv4-mapped,
 * IPv4-compatible or NAT64 IPv6 literal embeds, and any other literal as it
 * is. `::` and `::1` are themselves, not IPv4 addresses.
 */
function reachedAddress(literal: string): string {
  if (isIP(literal) !== 6) return literal;
  const groups = ipv6Groups(literal);
  const zeros = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0);
  const mapped = zeros(0, 5) && groups[5] === 0xffff;
  const compatible = zeros(0, 6) && !(groups[6] === 0 && (groups[7] === 0 || groups[7] === 1));
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && zeros(2, 6);
  if (!mapped && !compatible && !nat64) return literal;
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

export interface EndpointPolicy {
  readonly allowInsecureHttp: boolean;
  readonly allowPrivateNetwork: boolean;
}

/** Why the gateway may not fetch this URL for a provider, or undefined when it may. */
export function endpointProblem(raw: string, policy: EndpointPolicy): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'it is not a URL';
  }
  if (url.username !== '' || url.password !== '') return 'it carries credentials';
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = isLoopbackHostname(hostname);
  if (url.protocol === 'http:') {
    if (!loopback) return 'it is plain http to a host other than this machine';
    if (!policy.allowInsecureHttp) return 'it is plain http; set allowInsecureHttp: true for a loopback development provider';
  } else if (url.protocol !== 'https:') {
    return `the scheme ${url.protocol} is not https`;
  }
  const literal = isIP(hostname) !== 0;
  const reached = literal ? reachedAddress(hostname) : hostname;
  if (METADATA_ADDRESSES.has(reached) || METADATA_NAMES.has(hostname) || (hostname.startsWith('metadata') && hostname.endsWith('.internal'))) {
    return 'it is a cloud metadata address';
  }
  if (!literal) {
    // The one name known to be this machine without resolving it.
    return loopback && !policy.allowInsecureHttp && !policy.allowPrivateNetwork ? 'it is this machine; set allowInsecureHttp: true for a loopback development provider' : undefined;
  }
  if (NEVER.check(reached, family(reached))) return 'it is a link-local or unspecified address';
  if (isPrivateOrLoopback(reached)) {
    const toThisMachine = LOOPBACK.check(reached, family(reached));
    if (toThisMachine ? !policy.allowInsecureHttp && !policy.allowPrivateNetwork : !policy.allowPrivateNetwork) {
      return 'it is a private or loopback address; set allowPrivateNetwork: true if the provider really lives there';
    }
  }
  return undefined;
}

export class OidcNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcNetworkError';
  }
}

async function capped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw new OidcNetworkError(`an identity provider response is larger than ${maxBytes} bytes`);
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw new OidcNetworkError(`an identity provider response is larger than ${maxBytes} bytes`);
    }
    chunks.push(next.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A fetch that enforces the endpoint policy on every request it makes: the
 * URL, no redirect, the timeout and the size cap. oauth4webapi is handed this
 * as its `customFetch`, so no request it makes escapes the checks.
 */
export function guardedFetch(policy: EndpointPolicy, base: Fetcher = (url, init) => fetch(url, init)): Fetcher {
  return async (url, init) => {
    const problem = endpointProblem(url, policy);
    if (problem !== undefined) throw new OidcNetworkError(`refusing an identity provider request to ${new URL(url).origin}: ${problem}`);
    const response = await base(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(OIDC_REQUEST_TIMEOUT_MS) });
    if (response.status >= 300 && response.status < 400) throw new OidcNetworkError('an identity provider endpoint answered with a redirect, which is never followed');
    const body = await capped(response, OIDC_MAX_RESPONSE_BYTES);
    const payload = body.byteLength === 0 && (response.status === 204 || response.status === 304) ? null : new Blob([body as Uint8Array<ArrayBuffer>]);
    return new Response(payload, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
