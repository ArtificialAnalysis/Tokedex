// Where an operator-declared model may send traffic. An operator model's base
// URL is operator input, so it is checked twice: statically when a declaration
// is loaded, and against every DNS answer when a connection is opened (see
// `egress.ts`).

import { isIPv4, isIPv6 } from 'node:net';
import { classifyAddress, type AddressClass } from '@tokedex/core/internal/guarded-lookup';

export interface OperatorOriginPolicy {
  /**
   * Allow loopback, private, CGNAT and unique-local destinations, and plain
   * http to them. Startup configuration only; off by default.
   */
  readonly allowPrivateNetworkOrigins: boolean;
}

export class OperatorOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorOriginError';
  }
}

/** Whether a destination of this class may be reached over this scheme. */
export function admitsDestination(addressClass: AddressClass, scheme: 'http:' | 'https:', policy: OperatorOriginPolicy): string | undefined {
  if (addressClass === 'blocked') return 'is a blocked address';
  if (addressClass === 'private' && !policy.allowPrivateNetworkOrigins) return 'is a private-network address and private-network origins are not enabled';
  if (addressClass === 'public' && scheme === 'http:') return 'is a public address and plain http is allowed only to private-network origins';
  return undefined;
}

// Metadata services reachable by name; their addresses are blocked as well.
const BLOCKED_HOSTNAMES = new Set(['metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal']);

export interface OperatorOrigin {
  /** The canonical base URL; the client appends `/v1/chat/completions`. */
  readonly baseUrl: string;
  /** Scheme, host and port only: what logs and observability may record. */
  readonly origin: string;
  readonly scheme: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: number;
}

function hostnameOf(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

/**
 * Validate an operator base URL before it is admitted. Throws
 * OperatorOriginError naming the first rule it breaks.
 */
export function validateOperatorBaseUrl(value: string, policy: OperatorOriginPolicy): OperatorOrigin {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OperatorOriginError('base URL is not an absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new OperatorOriginError('base URL must use https');
  const scheme = url.protocol;
  if (scheme === 'http:' && !policy.allowPrivateNetworkOrigins) {
    throw new OperatorOriginError('base URL must use https; plain http needs private-network origins enabled');
  }
  if (url.username !== '' || url.password !== '') throw new OperatorOriginError('base URL must not contain credentials');
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
    throw new OperatorOriginError('base URL must not contain a query or fragment');
  }
  const pathname = url.pathname === '/' ? '' : url.pathname;
  if (value !== `${url.protocol}//${url.host}${pathname}` || pathname.includes('//') || pathname.endsWith('/')) {
    throw new OperatorOriginError('base URL must be written in canonical form, without a trailing slash');
  }
  if (/\/v1$/u.test(pathname)) {
    throw new OperatorOriginError('base URL must not end in /v1; /v1/chat/completions is appended to it');
  }
  const hostname = hostnameOf(url);
  if (isIPv4(hostname) || isIPv6(hostname)) {
    const refused = admitsDestination(classifyAddress(hostname), scheme, policy);
    if (refused !== undefined) throw new OperatorOriginError(`base URL host ${refused}`);
  } else {
    if (hostname.endsWith('.')) throw new OperatorOriginError('base URL host must not end with a dot');
    const name = hostname.toLowerCase();
    if (BLOCKED_HOSTNAMES.has(name)) throw new OperatorOriginError('base URL host is a metadata service');
    if ((name === 'localhost' || name.endsWith('.localhost')) && !policy.allowPrivateNetworkOrigins) {
      throw new OperatorOriginError('base URL host is loopback and private-network origins are not enabled');
    }
  }
  const port = url.port === '' ? (scheme === 'https:' ? 443 : 80) : Number(url.port);
  return Object.freeze({ baseUrl: value, origin: url.origin, scheme, hostname, port });
}
