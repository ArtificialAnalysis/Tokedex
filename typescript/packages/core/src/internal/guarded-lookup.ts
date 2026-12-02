// Which addresses a connection may reach, judged on what a name actually
// resolves to, before the socket connects, so DNS cannot be rebound between
// validation and connection. Node only: the portable graph must not import
// this module, and the SDK and the gateway reach it through its own subpath.

import dns, { type LookupAddress } from 'node:dns';
import { BlockList, isIPv4, isIPv6, type LookupFunction } from 'node:net';

/** Where an address leads: the public internet, a private network, or nowhere a connection should go. */
export type AddressClass = 'public' | 'private' | 'blocked';

function blockList(ipv4: readonly (readonly [string, number])[], ipv6: readonly (readonly [string, number])[]): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of ipv4) list.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of ipv6) list.addSubnet(network, prefix, 'ipv6');
  return list;
}

// Unroutable, reserved, documentation and multicast space, link-local (cloud
// metadata at 169.254.169.254), the Alibaba and Oracle metadata addresses, and
// IPv6 transition forms whose embedded IPv4 cannot be judged safely.
const ALWAYS_BLOCKED = blockList([
  ['0.0.0.0', 8],
  ['100.100.100.200', 32],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
], [
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fd00:ec2::254', 128],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
]);

const PRIVATE = blockList([
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
], [
  ['::1', 128],
  ['fc00::', 7],
]);

const IPV4_COMPATIBLE = blockList([], [['::', 96]]);
// Forms that carry an IPv4 destination in their last 32 bits: NAT64 and
// SIIT's IPv4-translated addresses. They are judged as that IPv4 address.
const EMBEDS_IPV4 = blockList([], [['64:ff9b::', 96], ['::ffff:0:0:0', 96]]);

function ipv6Hextets(address: string): readonly number[] {
  const [head = '', tail] = address.split('::');
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((hextet) => Number.parseInt(hextet, 16)));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function embeddedIPv4(address: string): string {
  const hextets = ipv6Hextets(new URL(`http://[${address}]`).hostname.slice(1, -1));
  const high = hextets[6] ?? 0;
  const low = hextets[7] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** Classify one IP address. Anything that is not a plain IPv4 or IPv6 address is blocked. */
export function classifyAddress(address: string): AddressClass {
  if (isIPv4(address)) {
    if (ALWAYS_BLOCKED.check(address, 'ipv4')) return 'blocked';
    return PRIVATE.check(address, 'ipv4') ? 'private' : 'public';
  }
  if (!isIPv6(address) || address.includes('%')) return 'blocked';
  // IPv4-mapped addresses are matched against the IPv4 subnets by BlockList.
  if (ALWAYS_BLOCKED.check(address, 'ipv6')) return 'blocked';
  if (PRIVATE.check(address, 'ipv6')) return 'private';
  if (EMBEDS_IPV4.check(address, 'ipv6')) return classifyAddress(embeddedIPv4(address));
  if (IPV4_COMPATIBLE.check(address, 'ipv6')) return 'blocked';
  return 'public';
}

/** Resolves a name to every address it has. */
export type LookupResolver = (hostname: string, options: { readonly all: true; readonly family?: number }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

const systemResolver: LookupResolver = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true, ...(options.family === undefined ? {} : { family: options.family }) }, callback);
};

/**
 * A `lookup` for net/tls connect that resolves every address and refuses the
 * connection when `refusal` returns an error for the answer, rather than
 * filtering: a mixed answer is itself a sign of rebinding. An answer with no
 * addresses never connects, whatever `refusal` says.
 */
export function guardedLookup(refusal: (hostname: string, addresses: readonly LookupAddress[]) => Error | undefined, resolve: LookupResolver = systemResolver): LookupFunction {
  return ((hostname: string, lookupOptions: { readonly all?: boolean; readonly family?: number | string }, callback: (...args: unknown[]) => void) => {
    const family = typeof lookupOptions.family === 'number' && lookupOptions.family !== 0 ? lookupOptions.family : undefined;
    resolve(hostname, { all: true, ...(family === undefined ? {} : { family }) }, (error, addresses) => {
      if (error !== null) return callback(error);
      const refused = refusal(hostname, addresses);
      if (refused !== undefined) return callback(refused);
      const [first] = addresses;
      if (first === undefined) return callback(Object.assign(new Error(`${hostname} has no addresses`), { code: 'ENOTFOUND' }));
      if (lookupOptions.all === true) return callback(null, addresses);
      return callback(null, first.address, first.family);
    });
  }) as LookupFunction;
}
