# Embedding the gateway

Embed the gateway's `fetch` handler in your application to add middleware or
call the Responses API in-process, without a listening server. Both paths use
the gateway's authentication, model scopes and routing.

## Shared setup

Build the [gateway package tarball](../typescript/packages/gateway/README.md#installing-a-release-artifact).
In a Node.js project, run `npm install hono /path/to/tokedex-gateway.tgz`,
using your actual tarball path. Set `OPENAI_API_KEY` in your shell. Save this
example as `embed.mjs` and run `node embed.mjs`. It sends one request to OpenAI,
which can incur charges.

```js
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { computeMasterKeyVerifier, mintVirtualKey } from '@tokedex/gateway';
import { createCompiledConfigGateway } from '@tokedex/gateway/compiled/node';

const baseEnv = { ...process.env, TOKEDEX_VERIFIER_ROOT: randomBytes(32).toString('hex') };
const model = 'openai/gpt-6-luna';
const { token, entry } = mintVirtualKey(undefined, baseEnv);
const { gateway, close } = await createCompiledConfigGateway({
  schemaVersion: 'compiled-gateway-config.v2',
  server: {
    port: 0,
    masterKeyVerifier: computeMasterKeyVerifier(randomBytes(32).toString('hex'), baseEnv),
  },
  virtualKeys: [{ ...entry, allowedModels: [model] }],
}, { baseEnv });
const app = new Hono();

app.use('*', async (context, next) => {
  await next();
  context.header('x-application', 'example');
});
app.all('*', (context) => gateway.app.fetch(context.req.raw));

try {
  const response = await app.request('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: 'Hello' }),
  });
  if (!response.ok) throw new Error(await response.text());
  console.log(await response.json());
} finally {
  await close();
}
```

The gateway uses the installed catalogue and reads provider credentials from
`baseEnv`. This example creates a virtual key and verifier root for the current
process. For a persistent deployment, load their existing values from your
application's trusted configuration. Keep the gateway open for the lifetime of
the parent app, then call `close()` after active requests finish.

## Middleware in a parent Hono app

Add request logging, application authentication, rate limiting or headers in
the parent app. Its middleware runs before the gateway's built-in
authentication and can short-circuit a request. It does not replace the
gateway's bearer, model-scope or admission checks.

Parent middleware runs before the compiled host's bearer and scope checks. A parent response can short-circuit before provider dispatch. Add middleware in the parent app; the gateway has no middleware option of its own.

The compiled app sets `x-tokedex-request-id`, `x-request-id` and `request-id` on every response it produces, errors included. A response that a parent middleware returns without calling the gateway carries none.

### Ordering relative to the built-in auth step

Because the gateway's Bearer check is **inline in the handler**, the order for a
request is always:

```
your outer middleware(s)  →  gateway route handler  →  authenticate()  →  … pipeline …
        (runs first)              (runs after)          (built-in)
```

- **To gate access _before_ the built-in check** (an outer API key, an allow-list,
  IP filtering): put it in a middleware and **short-circuit** — return
  `401`/`403` (or `429` for a limiter) without forwarding inward. The gateway
  never authenticates a request you've already rejected.
- **To layer _on top of_ the built-in check** (e.g. per-API-key quotas): let
  the request through, and enforce your policy after the response, or coordinate
  with the model scopes of [configuration-mode API keys](./virtual-keys.md).
- **To observe only** (logging, metrics, tracing): forward inward unconditionally
  and read the status/latency on the way back out.

### HTTP Basic clients

The gateway accepts Bearer credentials, not HTTP Basic authentication. For
`/v1`, use an API key from [store mode](./user-management/README.md#14-keys)
or [configuration mode](./virtual-keys.md). In store mode, the master key is
for administration, not inference.

If a client can only send Basic, authenticate it in your parent middleware or
at your reverse proxy, then forward `Authorization: Bearer <API key>`. That
translation is ordinary application code; keep its credentials outside the
gateway configuration.

## Calling the gateway in-process

The example's `app.request` calls the handler and parent middleware without
opening a socket. It dispatches to your configured provider. To call the
gateway directly, pass a `Request` to `gateway.app.fetch`.

### Responses request and response shape

`model` is a public model id served by the gateway, and `input` is text or an
ordered list of Responses items. Optional controls must be supported by the
selected model. Reasoning and tool replay may be tied to a provider; the
gateway refuses combinations it cannot translate safely.

Responses streaming emits typed lifecycle events, not a Chat Completions
`[DONE]` marker. Buffered and streamed responses report the public model id and
usage. Your application supplies the storage and retention limits for
continued conversations.

### The same call over HTTP

For comparison, send the same request to a running gateway on its default
port, 4000 (see the [gateway README](../typescript/packages/gateway/README.md)
for how to start one):

```bash
# Set TOKEDEX_API_KEY to an API key minted in the dashboard or control plane.
curl http://localhost:4000/v1/responses \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"openai/gpt-6-luna","input":"Hello"}'
```

For streaming, add `"stream": true` and read the Responses typed-event SSE
lifecycle (`response.created` → `response.output_text.delta`… →
`response.completed`). In-process, iterate the streamed `Response` body the
same way.

## See also

- [Endpoint hardening](./hardening.md) — auth, TLS, body limits, network binding, and rate limiting end-to-end.
- [API keys in store mode](./user-management/README.md#14-keys) and [configuration-mode API keys](./virtual-keys.md) — the gateway's built-in scoped-token auth.
- [Gateway README — Embedding](../typescript/packages/gateway/README.md#embedding) — gateway composition entrypoints.
- Calling from Python or Rust? Use the [SDKs](https://tokedex.artificialanalysis.ai/sdk/quickstart).
