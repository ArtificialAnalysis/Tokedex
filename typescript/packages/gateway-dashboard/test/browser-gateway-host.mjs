// The process one Playwright worker's gateways run in, one after another:
// browser-gateway-process.mjs forks it and asks for each. Kept for the
// worker's life, it loads the gateway and its catalogue once, so a fresh
// install costs a test well under a second. One runs at a time: the process
// has a single fingerprint cache, primed from the install it serves.
import { subscribe } from 'node:diagnostics_channel';

import { startBrowserGateway } from './browser-gateway.mjs';

let gateway;
/** Whether the next test that changes nothing in its gateway may have this one. */
let shared = false;
/** What a shared gateway was made to change, which the next test would find. A sign-in is seen by its own browser alone. */
let changes = [];
subscribe('http.server.response.finish', ({ request, response }) => {
  const reads = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) || request.url === '/auth/v1/session';
  if (!reads && response.statusCode < 400) changes.push(`${request.method} ${request.url}`);
});
const close = async (keepAs) => {
  const closing = gateway;
  gateway = undefined;
  await closing?.close(keepAs);
};
const requests = {
  async start({ kind, from, share }) {
    if (!share || !shared) await close();
    shared = share;
    gateway ??= await startBrowserGateway(kind, from);
    changes = [];
    const { base, masterKey, config, playgroundModel } = gateway;
    return { base, masterKey, config, playgroundModel };
  },
  /** Ends the gateway and keeps what it holds as the install `name`. */
  keep: ({ name }) => close(name),
  changes: async () => changes,
  stop: () => close(),
};
process.on('message', ({ id, request, options }) => {
  requests[request](options).then(
    (result) => process.send({ id, result }),
    (error) => process.send({ id, error: error instanceof Error ? error.stack : String(error) }),
  );
});
// However the worker ends, its gateway's state is removed.
const end = () => void close().finally(() => process.exit(0));
process.on('disconnect', end);
process.on('SIGTERM', end);
