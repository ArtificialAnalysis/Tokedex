// Who is on the other end of a sign-in request, for throttling and the
// session list.
//
// The socket peer is the only address the gateway can trust by itself.
// `X-Forwarded-For` is read only when that peer is a proxy the operator named
// in TOKEDEX_TRUSTED_PROXIES, and then from the right: the right-most hop
// that is not a trusted proxy is the client, because everything left of it
// was written by whoever sent the request.
//
// Buckets: an IPv4 address is its own bucket, an IPv6 address its /64. A
// single host is routinely handed a whole /64, so bucketing by /128 would give
// an attacker an unbounded supply of fresh buckets. Each also has two coarser
// buckets (a /24 and a /16, a /48 and a /32), which the throttle falls back to
// when a spray has used up its memory for the finer ones.

import { BlockList, isIP } from 'node:net';
import { GatewayError, type EnvSource } from '@tokedex/engine';

export const TRUSTED_PROXIES_ENV = 'TOKEDEX_TRUSTED_PROXIES';

export interface TrustedProxies {
  readonly empty: boolean;
  contains(address: string): boolean;
}

/**
 * The textual form of an address with brackets, a zone and IPv4 mapping
 * removed, so `::ffff:10.0.0.1` and `10.0.0.1` are one address, or undefined
 * when it is not an IP address.
 */
export function normalizeAddress(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let text = raw.trim();
  if (text.startsWith('[') && text.includes(']')) text = text.slice(1, text.indexOf(']'));
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text);
  if (mapped?.[1] !== undefined) text = mapped[1];
  return isIP(text) === 0 ? undefined : text.toLowerCase();
}

function familyOf(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === 4 ? 'ipv4' : 'ipv6';
}

/** Parse the comma- or space-separated list of CIDRs and addresses; any bad entry refuses the boot. */
export function parseTrustedProxies(raw: string | undefined): TrustedProxies {
  const list = new BlockList();
  let count = 0;
  for (const entry of (raw ?? '').split(/[\s,]+/).filter((part) => part !== '')) {
    const slash = entry.indexOf('/');
    const address = normalizeAddress(slash < 0 ? entry : entry.slice(0, slash));
    const prefixText = slash < 0 ? undefined : entry.slice(slash + 1);
    const refuse = (): never => {
      throw new GatewayError('Configuration', `${TRUSTED_PROXIES_ENV} entry "${entry.slice(0, 64)}" is not an IP address or CIDR range`);
    };
    if (address === undefined) refuse();
    const family = familyOf(address!);
    if (prefixText === undefined) {
      list.addAddress(address!, family);
    } else {
      const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : Number.NaN;
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > (family === 'ipv4' ? 32 : 128)) refuse();
      list.addSubnet(address!, prefix, family);
    }
    count += 1;
  }
  return {
    empty: count === 0,
    contains: (address) => {
      const normalized = normalizeAddress(address);
      return normalized !== undefined && list.check(normalized, familyOf(normalized));
    },
  };
}

export function trustedProxiesFromEnv(env: EnvSource): TrustedProxies {
  return parseTrustedProxies(env[TRUSTED_PROXIES_ENV]);
}

const PRIVATE_RANGES = ((): BlockList => {
  const list = new BlockList();
  for (const [address, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) {
    list.addSubnet(address, prefix, 'ipv4');
  }
  list.addAddress('::1', 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  return list;
})();

/**
 * A loopback or private peer: what every request looks like behind
 * docker-proxy or a reverse proxy, so its address says nothing about the
 * client behind it.
 */
export function isPrivateOrLoopback(address: string): boolean {
  const normalized = normalizeAddress(address);
  return normalized !== undefined && PRIVATE_RANGES.check(normalized, familyOf(normalized));
}

/**
 * The client's address: the socket peer, or, when the peer is a trusted
 * proxy, the right-most `X-Forwarded-For` hop that is not one.
 */
export function clientAddress(peer: string | undefined, forwardedFor: string | undefined, trusted: TrustedProxies): string | undefined {
  const socket = normalizeAddress(peer);
  if (socket === undefined || trusted.empty || !trusted.contains(socket) || forwardedFor === undefined) return socket;
  let nearest = socket;
  const hops = forwardedFor.split(',');
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = normalizeAddress(hops[index]);
    // A hop no proxy of ours could have written ends what can be believed:
    // the nearest trusted proxy then stands for the client.
    if (hop === undefined) return nearest;
    if (!trusted.contains(hop)) return hop;
    nearest = hop;
  }
  return nearest;
}

/** Eight 16-bit groups of a valid IPv6 address. */
export function ipv6Groups(address: string): readonly number[] {
  let text = address;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', rest] = text.split('::');
  const headGroups = head === '' ? [] : head.split(':');
  const restGroups = rest === undefined || rest === '' ? [] : rest.split(':');
  const zeros = rest === undefined ? [] : new Array<string>(8 - headGroups.length - restGroups.length).fill('0');
  return [...headGroups, ...zeros, ...restGroups].map((group) => Number.parseInt(group, 16));
}

/**
 * The throttle buckets, finest first: an IPv4 address itself, its /24 and its
 * /16; an IPv6 address's /64, /48 and /32.
 */
export function addressBuckets(address: string): readonly [string, string, string] {
  const normalized = normalizeAddress(address) ?? address;
  if (isIP(normalized) !== 6) {
    const [a, b, c] = normalized.split('.');
    return [normalized, `${a}.${b}.${c}.0/24`, `${a}.${b}.0.0/16`];
  }
  const groups = ipv6Groups(normalized).map((group) => group.toString(16));
  const prefix = (count: number) => `${groups.slice(0, count).join(':')}::/${count * 16}`;
  return [prefix(4), prefix(3), prefix(2)];
}

/** What the session list shows of an address: its /24 or /48, never the address. */
export function addressPrefix(address: string | undefined): string | null {
  const normalized = normalizeAddress(address);
  if (normalized === undefined) return null;
  if (isIP(normalized) === 4) return `${normalized.split('.').slice(0, 3).join('.')}.0/24`;
  return `${ipv6Groups(normalized).slice(0, 3).map((group) => group.toString(16)).join(':')}::/48`;
}

/** The socket peer `@hono/node-server` hands a handler, when there is one. */
export function socketPeer(env: unknown): string | undefined {
  const incoming = (env as { readonly incoming?: { readonly socket?: { readonly remoteAddress?: unknown } } } | undefined)?.incoming;
  const address = incoming?.socket?.remoteAddress;
  return typeof address === 'string' ? address : undefined;
}
