// Fetching a document URL a caller sent is fetching a URL a caller chose, so
// it is held to public https addresses, a few checked redirects, a size and a
// deadline. The DNS answer is the transport's to check: the SDK and the
// self-host gateway connect only to public addresses, and a Worker's egress
// cannot reach a private network.

import { DocumentInputError, type DocumentInputReason } from '../errors.js';
import { DEFAULT_MAX_DOCUMENT_BYTES } from './document-input.js';

/** Settings for fetching a document URL a caller supplied. */
export interface PublicDocumentFetchOptions {
  /** Sends one hop. It must not follow redirects itself, and must not connect to a name that resolves to a non-public address. */
  readonly transport: (url: string, init: RequestInit) => Promise<Response>;
  /** Largest body accepted, in bytes; defaults to the document size limit. */
  readonly maxBytes?: number;
  /** Time allowed for the whole fetch, in milliseconds. */
  readonly timeoutMs?: number;
  /** Most redirects followed, each checked as a new request. */
  readonly maxRedirects?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', 'metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal']);

function refused(reason: DocumentInputReason, message: string, statusCode?: number): DocumentInputError {
  return new DocumentInputError({ kind: 'DocumentInput', subkind: 'InvalidDocument', reason, message, ...(statusCode === undefined ? {} : { statusCode }) });
}

// Loopback, private, shared, link-local (cloud metadata), documentation,
// benchmarking, multicast and reserved IPv4 space.
const NON_PUBLIC_IPV4: readonly (readonly [number, number])[] = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12],
  [0xc0000000, 24], [0xc0000200, 24], [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
  [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
];

function publicIpv4(hostname: string): boolean | undefined {
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname)?.slice(1).map(Number);
  if (octets === undefined) return undefined;
  const address = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  return !NON_PUBLIC_IPV4.some(([network, prefix]) => (address >>> (32 - prefix)) === (network >>> (32 - prefix)));
}

/** A name without the root dots that make it absolute: `localhost.` resolves as `localhost` does. */
function withoutRootDots(hostname: string): string {
  let end = hostname.length;
  while (hostname[end - 1] === '.') end -= 1;
  return hostname.slice(0, end);
}

/** Why a URL may not be fetched, or undefined when it may. */
function urlRefusal(url: URL): string | undefined {
  if (url.protocol !== 'https:') return 'is not https';
  if (url.username !== '' || url.password !== '') return 'carries credentials';
  const hostname = withoutRootDots(url.hostname.toLowerCase());
  // An IPv6 literal could name any interface of this network; documents live at names.
  if (hostname.startsWith('[')) return 'is an IPv6 literal';
  const ipv4 = publicIpv4(hostname);
  if (ipv4 === false) return 'is not a public address';
  if (ipv4 === undefined && (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost') || hostname.endsWith('.internal') || hostname.endsWith('.local') || !hostname.includes('.'))) {
    return 'is not a public name';
  }
  return undefined;
}

function limited(response: Response, maximum: number): Response {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maximum) {
    void response.body?.cancel().catch(() => undefined);
    throw refused('too-large', `document declares ${declared} bytes, over the ${maximum}-byte limit`);
  }
  if (response.body === null) return response;
  let seen = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maximum) controller.error(refused('too-large', `document is over the ${maximum}-byte limit`));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * A fetch for document URLs a caller sent: only https URLs naming a public
 * host, following at most `maxRedirects` redirects and checking each one,
 * within `timeoutMs` and `maxBytes`. It throws `DocumentInputError` for
 * what it refuses.
 */
export function publicDocumentFetch(options: PublicDocumentFetchOptions): typeof fetch {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) throw new TypeError('document fetch accepts a URL, not a Request');
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal === undefined || init.signal === null ? timeout : AbortSignal.any([init.signal, timeout]);
    let url: URL;
    try {
      url = new URL(String(input));
    } catch {
      throw refused('url-refused', 'document URL is not an absolute URL');
    }
    for (let hop = 0; ; hop++) {
      const refusal = urlRefusal(url);
      if (refusal !== undefined) throw refused('url-refused', `document URL ${hop === 0 ? '' : `redirect ${hop} `}${refusal}`);
      let response: Response;
      try {
        response = await options.transport(url.href, { method: 'GET', headers: init?.headers ?? {}, redirect: 'manual', signal });
      } catch (error) {
        if (timeout.aborted && init?.signal?.aborted !== true) throw refused('unreachable', `document URL did not answer within ${timeoutMs} ms`);
        throw error;
      }
      const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null;
      if (location === null) return limited(response, maxBytes);
      await response.body?.cancel().catch(() => undefined);
      if (hop >= maxRedirects) throw refused('unreachable', `document URL redirected more than ${maxRedirects} times`, response.status);
      try {
        url = new URL(location, url);
      } catch {
        throw refused('unreachable', 'document URL redirected to an invalid URL', response.status);
      }
    }
  }) as typeof fetch;
}
