// Loaded with `--import` into the compiled canary's child gateway, never
// shipped. Compiled provider routes are sealed to real origins, so this sends
// the compiled OpenAI origin to the local mock upstream and refuses every other
// non-loopback request, through fetch and the node:http and node:https
// clients alike, and every non-loopback socket beneath them: spend alerts'
// own Slack connection pool and the mail library dial through `net` and `tls`
// directly. No sentinel may leave the machine.

import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { CANARY_PROVIDER_ORIGIN as PROVIDER_ORIGIN } from './sentinel-canary-origin.fixtures.js';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const upstream = process.env.SENTINEL_CANARY_UPSTREAM;
if (upstream === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(upstream)) {
  throw new Error('SENTINEL_CANARY_UPSTREAM must name the loopback mock upstream origin');
}

function refuse(host: string): Error {
  return new Error(`sentinel canary refused egress to ${host}`);
}

const loopbackFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === PROVIDER_ORIGIN) {
    const target = `${upstream}${url.pathname}${url.search}`;
    return loopbackFetch(input instanceof Request ? new Request(target, input) : target, init);
  }
  if (LOOPBACK.has(url.hostname)) return loopbackFetch(input, init);
  return Promise.reject(refuse(url.hostname));
};

// `request(url | options, [options], [callback])`, resolved as Node resolves
// it: the URL's fields, then an options object over them, then `hostname`
// before `host` (which may carry a port), then localhost.
function requestedHost(args: readonly unknown[]): string {
  const [first, second] = args;
  let merged: { readonly hostname?: unknown; readonly host?: unknown } = {};
  if (typeof first === 'string' || first instanceof URL) {
    const url = new URL(first);
    merged = { hostname: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname, host: url.host };
    if (second !== null && typeof second === 'object') merged = { ...merged, ...second };
  } else if (first !== null && typeof first === 'object') {
    merged = first;
  }
  if (typeof merged.hostname === 'string' && merged.hostname !== '') return merged.hostname;
  if (typeof merged.host === 'string' && merged.host !== '') return merged.host.replace(/:\d+$/u, '');
  return 'localhost';
}

for (const client of [http, https] as const) {
  for (const method of ['request', 'get'] as const) {
    const original = client[method] as (...args: unknown[]) => unknown;
    (client as unknown as Record<string, unknown>)[method] = function guarded(this: unknown, ...args: unknown[]) {
      const host = requestedHost(args);
      if (!LOOPBACK.has(host)) throw refuse(host);
      return Reflect.apply(original, this, args);
    };
  }
}

// Every TCP or TLS connection starts at `Socket.prototype.connect`:
// `net.connect`, `net.createConnection` and `tls.connect` call it, as do
// undici and nodemailer. Its arguments are `(options[, cb])`, `(path[, cb])`,
// `(port[, host][, cb])`, or the `[options, cb]` pair `net.connect` has
// already normalised; a path is a local socket, and a missing host is
// localhost.
function dialledHost(args: readonly unknown[]): string | undefined {
  const [first, second] = args;
  const target = Array.isArray(first) ? (first as readonly unknown[])[0] : first;
  if (typeof target === 'number' || (typeof target === 'string' && /^\d+$/u.test(target))) return typeof second === 'string' && second !== '' ? second : 'localhost';
  if (typeof target === 'string') return undefined;
  if (target !== null && typeof target === 'object') {
    const { path, host } = target as { readonly path?: unknown; readonly host?: unknown };
    if (typeof path === 'string') return undefined;
    return typeof host === 'string' && host !== '' ? host : 'localhost';
  }
  return 'localhost';
}

const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
  const host = dialledHost(args);
  if (host !== undefined && !LOOPBACK.has(host)) throw refuse(host);
  return Reflect.apply(socketConnect, this, args) as net.Socket;
} as typeof socketConnect;

syncBuiltinESMExports();
