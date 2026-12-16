# Parity corpus

A curl request to the self-hosted TypeScript gateway and the same call through
each SDK (TypeScript, Python, Rust) must give the same result. This directory is
the language-neutral record of that claim: what each case sends, what the
provider answers, and what the gateway returned to curl.

| File | What it is | Written by |
|---|---|---|
| `operations.v1.json` | Every inference operation: its gateway route, whether it streams, the native-wire type of its result, and its method in each SDK. `gatewayOnly` lists the gateway's other routes, which have curl-only cases. | hand |
| `normalize.v1.json`, `normalize/vectors.v1.json` | What may differ between two runs of one case, and vectors every language's normaliser must pass. | hand |
| `cases/<family>/<id>.json` | One case (`parity-case.v1`). | the gateway reference |
| `authorities.v1.json` | The sealed compiled authorities the cases serve, on the gateway and in every embedded SDK, by name (`parity-authorities.v1`, below). | the gateway reference |
| `goldens/<family>/<id>.json` | What curl sent and the gateway answered, the upstream requests it made, and the normalised outcome (`parity-golden.v1`). | the gateway reference |
| `manifest.v1.json` | sha256 of every case file, `authorities.v1.json`, the contract files and the installed catalogue the goldens were written from. | the gateway reference |

Cases, authorities, goldens and the manifest are generated: never edit them.

`authorities.v1.json` is `{ "schemaVersion": "parity-authorities.v1", "shared": {…},
"authorities": { "<name>": … } }`. A compiled Group embeds its projection
contract and operation, so a subtree that repeats across the authorities is
stored once under `shared` and appears in its place as `{ "$shared": "<key>" }`.
A driver expands an authority by replacing every object whose only member is
`$shared` with that entry, recursively; the result is the sealed authority, and
the SDK's seal check refuses anything else.
A catalogue change makes them stale; a stale corpus fails the reference and
every SDK driver with the command below.
The case definitions are TypeScript fixtures beside the reference driver
(`typescript/packages/gateway/src/compiled/parity/`), because they derive the
deployments, upstream model names and authorities from the installed catalogue.
Regenerate after changing a definition, the catalogue, or gateway behaviour:

```sh
cd typescript
pnpm exec vitest run --update --project parity:gateway
```

## Drivers

| Driver | Where | Seam |
|---|---|---|
| Gateway reference (curl) | `typescript/packages/gateway/src/compiled/parity.reference*.test.ts`, project `parity:gateway` | `startCompiledNodeGateway(deps, { port: 0 })` on loopback; upstream through `ports.fetchImpl` |
| TypeScript SDK | `typescript/packages/sdk/src/parity*.test.ts`, project `parity:typescript` | `RouterOptions.fetch` |
| Python SDK | `python/tests/parity/test_parity.py` | `http_client` with an httpx `MockTransport` |
| Rust SDK | `rust/crates/tokedex/tests/parity.rs` | `RouterBuilder::transport` |

The gateway reference and the TypeScript driver are each several test files,
so that Vitest runs a driver on every core. A case runs in the driver file of
its first step's operation: `responses.create`, `responses.stream`,
`chat.completions.create`, `chat.completions.stream`, `messages.create` and
`messages.stream` have a file each, and the cases that start with any other
operation share one. `parity.reference.test.ts` and `parity.test.ts` hold what
spans the corpus; the reference's alone writes `authorities.v1.json` and
`manifest.v1.json` and removes the files of cases that no longer exist, so
running one driver file with `--update` rewrites only its own cases and
goldens.

A failing reference case prints the curl commands that reproduce it;
`TOKEDEX_PARITY_SERVE=<case id>` keeps that case's gateway on `127.0.0.1:4590`
for ten minutes so they can be rerun by hand.

## A case

```jsonc
{
  "schemaVersion": "parity-case.v1",
  "id": "usage/chat-reports-anthropic-cache-writes",
  "source": "<node:test title> > <case name>",   // where it came from
  "authority": "native",                           // authorities.v1.json: authorities.native
  "credentials": { "ANTHROPIC_API_KEY": "…" },    // by credential reference
  "router": { "ownerKey": "virtual:…" },           // embedded Router options; "batch": { "receiptSecret", "xiaomiBatchOrigin" }; "providerOrder": { "<model>": ["…"] } in both modes
  "steps": [{ "operation": "chat.completions.create", "body": { … }, "headers": { … }, "fidelity": "strict", "providers": ["…"], "providerOrder": ["…"], "curlHeaders": { … } }],
  "upstream": [{ "status": 200, "json": { … } }], // served in order
  "expect": { "accepted": true, "dispatches": 1 },
  "generatedClocks": ["completed_at"],
  "modes": ["embedded", "gateway-client"],
  "skip": { "python": { "ledger": "<short label>", "reason": "…" } }
}
```

- **Steps.** `operation` is an `operations.v1.json` id. `body` is the native
  request; a Gemini step's `model` moves into the URL path. A streaming step's
  HTTP body also carries the route's `body` (`"stream": true`). `headers` are sent
  by curl and passed to the SDK call as its headers; `fidelity` is only the SDK
  call option (curl states policy through the `x-tokedex-fidelity-policy` header,
  when a case gives one). Likewise `providers` is only the SDK call's providers
  option; curl pins through the case's `x-tokedex-provider` header, and an SDK
  given both sends their intersection, which a case keeps equal.
  `providerOrder` is only the SDK call's provider order option; curl orders
  through the case's `x-tokedex-provider-order` header, and an SDK given both
  must find them equal. A case's `router.providerOrder` is the Router's
  per-model order, given to the Router in both modes; `curlHeaders` are the
  headers curl sends for it (a gateway-mode SDK derives them from that config),
  which the SDKs never send as call headers. In later steps, `"previous_response_id": "$previous"`
  becomes the previous step's Responses id and any `"$nativeCallId"` string the
  previous step's first native tool-call id (Chat `tool_calls[].id`, Messages
  `tool_use.id`, buffered or the first streamed one).
- **Upstream.** Each recorded provider answer, served in order to the requests
  the gateway or SDK makes: `json` (`application/json`), `text` (SSE, or the
  stated `content-type`), or `base64`, with `status` and `headers`. A text body
  is delivered seven bytes at a time; `disconnectAtByte` errors the body there,
  `stallAtByte` with `stallMs` pauses it; `delayMs` waits before answering and
  rejects with the request's cancellation. A request beyond the list fails.
- **Repeated text.** `{ "$repeat": "a", "count": 1498000 }` in a body or an
  upstream JSON answer stands for that string written out; drivers write it out
  before sending or serving and fold any equal string back into the same object
  before comparing, so a multi-megabyte case stays small on disk.
- **Expect.** Checked on the reference, and on each SDK where it applies:
  `accepted`, the upstream `dispatches`, the gateway `status` of a refusal, an
  `issuePath` (an embedded refusal's `issues[].path`, or contained in the gateway
  message), `messageIncludes`, `streamErrorCode` with `streamIssuePath` (a
  refusal after the HTTP answer began: gateway clients see the code in the
  stream, embedded SDKs a response-phase `FidelityError` naming the path),
  `providerSubkind` (an embedded refusal is the provider's error with this
  subkind), and `upstreamBody` (fields the first upstream body carries
  unchanged).
- **Modes.** `embedded`: the SDK serves the case's expanded authority with the
  case's credentials and upstream. `gateway-client`: the SDK is pointed at a
  gateway whose answers are the golden's. The reference runs curl, except for a
  TypeScript-reference case (below). A case with no modes is curl-only.
- **Reference.** A case is curl against the gateway unless it says
  `"reference": "typescript"`: SDK behaviour no gateway has (a Router refusing an
  invalid authority, for one). The gateway reference then writes its golden
  from the TypeScript SDK, embedded, with no `exchanges`; such a case runs
  embedded only, and Python and Rust must send the same upstream requests and
  reach the same outcome. A Router an SDK refuses to build is that case's refusal.
- **Skip.** A recorded difference: the language (and, with `modes`, only those
  modes) differs from the gateway on this case; `ledger` labels the difference
  and `reason` says why. The driver still runs it and requires it to differ,
  so a fix that makes it match fails until the skip is removed.

## A golden, and what "match" means

```jsonc
{
  "schemaVersion": "parity-golden.v1",
  "case": "…", "caseDigest": "<sha256 of the case file>",
  "exchanges": [{ "request": { "method", "path", "headers", "body" }, "response": { "status", "headers", "body" | "events" | "text" } }],
  "upstream": [{ "method", "url", "body", "headers", "headerNames" }],
  "outcome": { "accepted": true, "result": … } | { "accepted": false, "status": 422, "error": { … } }
}
```

An SDK run matches when all of these hold:

1. **Upstream requests are identical** (embedded): each request it made,
   normalised as below, equals `upstream` in order.
2. **The normalised result is equal**: for an accepted case, the SDK's native
   result (a stream as its list of events; several steps as a list) normalised
   with the case's context equals `outcome.result`.
3. **The result is the public wire type**: each accepted step's result (each
   event, streamed) validates against the `wire` definition its operation names
   in `conformance/native-wire.v1.json`.
4. **A refusal is the same refusal**: embedded, it is refused with the expected
   issue path, message or in-stream issue; pointed at a gateway, its HTTP
   status, and code when the golden's error has one, equal the golden's. When
   the golden's error carries the gateway's fidelity report (`projectionReport`),
   the SDK's refusal discloses the same report. A stream the SDK returns whose
   events include an error event (data `type` `error` or `response.failed`, or
   a non-null `error`) is the refusal it reports, read as the reference reads
   the gateway's stream.

In `gateway-client` mode the SDK must also send exactly the golden's requests:
method, path with query, body, and the request header values
`normalize.v1.json` lists, with any credential header compared as `$api-key`.
The driver answers each with the golden's response: `events` serialised as
`event: <event>\ndata: <data>\n\n` records, `body` as JSON, or `text`.

## Normalisation

`normalizeResult(value, context)` where `context` is the case's supplied
strings (every string value in the `json` bodies and the JSON `data:` lines of
`text` bodies of `upstream`, plus the case's `supplied` list: configured
addresses such as public model ids) and `generatedClocks`:

- Walk the value depth first; visit an object's members in code-point order of
  their keys, and drop members whose value is absent.
- A member whose key is in `identities.keys`, whose value is a string the case
  did not supply, is a host-minted identity: replace it with `$identity-<n>`,
  `n` counting distinct identities in order of first visit. An empty one is an
  error. When the key is `id`, the object's `type` is `reasoning` and the value
  matches `^rs_tokedex_[0-9a-f]{32}$`, prefix the placeholder with
  `router-reasoning:`.
- Otherwise, on an object whose `object` is `response`, a member named in
  `generatedClocks`, and on an object whose `object` starts with
  `chat.completion`, the member `created`, is a host clock: replace it with
  `$clock`; it must be a number.
- Everything else is kept exactly.

An upstream request normalises to its method, URL, JSON body (or `null`), the
values of the `upstreamRequest.headerValues` headers it sent, and the sorted
lowercase names of all its headers less `upstreamRequest.headerNamesDropped`.

The goldens' `exchanges` are stable rather than normalised: the reference
replaces each host-minted identity with `$identity-<n>` (a router reasoning id
keeps its pattern) and each host clock with `clocks.stableValue`, wherever the
same string appears, so they still parse as the wire types.

## Coverage

- The reference compares the gateway's Hono routes with `operations.v1.json`
  and its `gatewayOnly` list; a gateway-only route has curl-only cases.
- Each driver checks that every operation has an accepted and a refused case it
  runs, and that the cases it ran are exactly the corpus less curl-only cases
  and its recorded differences (which it runs separately, expecting them to
  differ).
- The reference checks that every recorded difference names a ledger row.
- The Rust driver maps operations to SDK methods in a table of closures, so the
  compiler proves each method exists.
- Each SDK driver refuses a corpus whose files differ from `manifest.v1.json`.
