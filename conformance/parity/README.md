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
| `authorities.v1.json` | The sealed compiled authorities the cases serve, on the gateway and in every embedded SDK, by name, and the sha256 of the catalogue files they were taken from (`parity-authorities.v1`, below). | the gateway reference |
| `goldens/<family>/<id>.json` | What curl sent and the gateway answered, the upstream requests it made, the normalised outcome, and the sha256 of the case file it was written from (`parity-golden.v1`). | the gateway reference |
| `request-fields.v1.json` | Every field of every client API on every provider protocol: what the caller sent, what the provider received and what the caller was told (`parity-request-fields.v1`). | the gateway reference |
| `canonical-requests.v1.json` | Every field of the SDKs' own request type on every provider API, through the engine and through each provider client alone: what TypeScript sends the provider and tells the caller, or where it refuses the request (`parity-canonical-requests.v1`, below). | the gateway reference |
| `provider-answers.v1.json` | Provider answers that aren't the documented ones, and what each client receives (`parity-provider-answers.v1`). | the gateway reference |
| `call-options.v1.json` | The options every SDK call takes, such as a deadline and cancellation, and what each must do on every operation. | hand |

Every file the gateway reference writes is generated: never edit one. No file
holds a checksum of the whole corpus, so two changes that touch different cases
never meet in one. The one golden that shows the catalogue's own digests has
`$configuration-…` names in their place.

`authorities.v1.json` is `{ "schemaVersion": "parity-authorities.v1",
"catalogue": { "<file>": "<sha256>" }, "shared": {…},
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
removes the files of cases that no longer exist, so running one driver file
with `--update` rewrites only its own cases and goldens.

Run one case in each driver, and leave the corpus to CI:

```sh
# From typescript/, in the file of the case's first operation.
pnpm exec vitest run packages/gateway/src/compiled/parity.reference.<operation>.test.ts -t '<case id>'
pnpm exec vitest run packages/sdk/src/parity.<operation>.test.ts -t '<case id>'
# From python/ and rust/.
uv run pytest tests/parity -k '<case id>'
cargo test -p tokedex --test parity '<case id>'
```

A failing reference case prints the curl commands that reproduce it;
`TOKEDEX_PARITY_SERVE=<case id>` keeps that case's gateway on `127.0.0.1:4590`
for ten minutes so they can be rerun by hand.

## Rules that hold for every case

A golden shows that nothing changed. These suites, in `parity:gateway` beside
the reference, check what must be true whatever the case is, so a new field,
host or model is covered without a new test:

| Suite | Rule |
|---|---|
| `parity-request-fields` | A field that asks for something reaches the provider, changes the answer, is reported or is refused. A field that asks for nothing changes nothing. |
| `parity-provider-answers` | An undocumented provider answer gives the caller the answer or one error that blames the provider, every token count, and a report of what was lost or unusual. A value nobody has named never reaches a client of another API. |
| `parity-every-deployment` | On every deployment, a reasoning effort arrives as asked or the caller is told, an instruction means the same wherever the caller puts it, and best effort serves any conversation the ledger doesn't refuse, on a member of a Group as on the same member alone. |
| `parity-group-members`, `parity-router-models` | A Group serves what any of its members serves alone, and a router what any of its models does. |
| `parity-canonical-requests` | What an SDK sends, reports or refuses is the same in all three languages, for every field of their own request type (below). |
| `parity-unreviewed-host` | A host with no reviewed facts never loses anything the caller asked for without saying so. |

Python and Rust replay `request-fields.v1.json`, `canonical-requests.v1.json`,
`provider-answers.v1.json` and `call-options.v1.json`; TypeScript, which shares
the gateway's engine, replays the first and the last. A provider answer whose row
has `neverAsks` is one the named SDKs refuse to ask for: each must refuse the
request before it calls the provider.

The gaps that were there when a rule was added are listed by field, not by
model, in the `*-gaps.fixtures.ts` files beside the case definitions. A new gap
fails its suite, and so does an entry whose gap is closed, so the lists only
shrink. Fix a new gap instead of listing it. What stays as it is by decision is
listed beside them with its reason, as in `DECIDED` in
`request-field-gaps.fixtures.ts`, and is not a gap.

## The SDKs' own requests

`canonical-requests.v1.json` compares the three SDKs with one another, not with
the gateway. TypeScript is the reference. `parity-canonical-requests` in
`parity:gateway` writes what it does, and Python and Rust replay it:

- `requests` holds each request by name. Its values come from a table that names
  every field of `CanonicalResponseRequest`, every kind of input item, content
  part and tool, every provider option and raw field, and the tool settings that
  affect each other. A field added to the type fails the TypeScript build until
  the table describes it.
- `cells` holds one deployment of every provider API in the catalogue, served
  through the engine, and each provider client on its own. The first cell of an
  API runs every request. Another cell runs only those that TypeScript handles
  in a new way there.
- A row's `runs` say where the fidelity policy was set and whether the answer was
  streamed. `sent` is the body, `told` is each reported path and code, and
  `refused` is the paths a refusal names. Wording isn't compared, and neither is
  the path when TypeScript names none. `stream` is what a stream adds to every
  body of the cell.

What Python and Rust do differently is listed by cause in
`typescript/packages/gateway/src/compiled/parity/canonical-differences.json`,
with what the SDK does instead (`sent`, `refused` or `crashed`) and the `reason`
it may stay. Every listed SDK refuses clearly or serves the request correctly.
None loses a setting without saying so, crashes or sends a wrong body. The
reference copies the difference into the rows as `differs`. A difference that
isn't listed fails the SDK that has it. So does a listed one that is fixed or
that turns into another kind, so remove a cause with the change that fixes it. A
failing replay prints each request as a line of JSON.

One field is left out without a report on purpose: `createdBy` on the result of a
function or custom tool call. It says who made a result that a provider returned,
OpenAI's request types don't have it, and it changes nothing about what the
caller asked for. A client that sends an answer back sends it too, so it must not
cause a refusal either.

A cell keeps the deployment it was last recorded with, so a new model changes
nothing here. A new provider API adds a cell. If a cell's deployment is retired,
the cell takes another, and `parity-canonical-requests` names the listed
differences that no longer have a request. Remove those. A new cell or
deployment can show a listed cause in a new place: fix the cause, or add the
place under it.

## Catalogue compatibility

The [catalogue tests](compatibility/inventory.mjs) extend these drivers to
every listed deployment binding and eligible router path for Messages,
Responses and Chat Completions. These are the three incoming APIs in the
shared scenarios. A provider can use another native API. Operations outside
these scenarios keep their own driver cases above.

Run from the TypeScript workspace after building references, syncing the
Python environment with `uv sync --locked --all-extras` and installing Rust
and curl.

```sh
pnpm build:refs
AA_TEST_CONCURRENCY=4 pnpm run parity
```

This runs the gateway and all three SDKs against both sets of inputs. The
committed goldens pin expected behaviour, including gateway-client replay.
The catalogue comparison isolates individual deployments and controls which
router members are ready. Even an identical request body can take a
different route under those conditions. Both use the same SDK invocation,
tool ID substitution, stream handling and error recording.

Use `--goldens` or `--catalogue` to reproduce one part. CI runs the two
parts on the same runner so it can require the goldens and report catalogue
differences separately. A local run fails if either selected part fails.

The command prints the path to the report directory. To choose a new output
directory set `TOKEDEX_PARITY_REPORT`. Copy an exact case ID from
`results.jsonl` or the reproduction command in `findings.txt`. For example,

```sh
pnpm run parity --catalogue --case gateway/messages/best_effort/rank/aa/cheapest/pool/create --language python
```

Choose `typescript`, `python` or `rust`, or omit `--language` to compare all
three. A focused run needs only the selected SDK toolchains and the gateway.
It checks one ID even if a full run shares that request. A fallback may
need earlier gateway probes to identify eligible predecessors. They do
not count as SDK checks. A missing ID or invalid filter fails the run.

For a manual parity workflow run, supply the same `case_id` and `language`.
A focused report names only the SDKs checked and has a separate artifact.
Automatic CI runs reject case filters. This comparison never updates the
committed goldens.

Each ID records the incoming API, requested fidelity, scenario, target,
route and delivery method. Each listed deployment gets a buffered check per
incoming API in both `strict` and `best_effort`. A new deployment with the
same behaviour adds these checks without repeating every scenario.

`best_effort` is the default. Checks ending in `/omitted-policy` compare
an unconfigured SDK with an explicit best effort gateway request across
tool turns, approved approximations and router retries. On a strict-only
route, both requests must use the stronger policy. Historical `/default/`
rows remain historical. An explicit check or a capability representative
does not prove a default request ran against another deployment.

For hosted and cached search, the Group and the selected deployment must
both approve the translation. The omission check requires one provider
attempt, a successful reply and the approved disclosure. A separate check
expects a refusal before dispatch when only the Group grants explicit
permission and the deployment lacks native search.

For further direct checks, the inventory chooses the first deployment in
ID order for each distinct combination of incoming and provider dialect,
scenario, delivery method, fidelity, relevant capabilities and approvals.
It checks the member’s own bindings as well as the group’s advertised
capabilities. It separates tool choice and reasoning controls, and plain,
signed, redacted and encrypted state in the text and tool recordings.
The inventory also retains namespace refusal checks. A result applies
only to the named deployment and request.

For hosted search, every advertised incoming API and deployment or router
gets both policies. A precise refusal with zero provider attempts needs no
recording. After dispatch, the gateway and SDKs share the recording for the
actual provider request, including on fallback. The `searchProof` field
labels each outcome independently.

- **Captured** checks the translated reply against a recorded exchange.
- **Provider limitation** identifies an aspect the provider did not deliver.
- **Controlled** checks translation with the constructed DeepSeek example.
- **Request only** checks admission, dispatch and the handling of a
  controlled provider rejection when no exact recording is available.

The last three appear under **Unverified hosted search**. A match in
these rows proves parity only for the behaviour observed. The report
counts each incoming API and target once and lists the affected policies,
routes and deployments.

For the same target, policy, delivery and available members, one full-pool
request can exercise text, reasoning and ranking. One hosted reply can
exercise execution, answer and citation. The runner checks that the inputs
match and verifies each assertion independently. The `execution` field links
each result to its request. Missing evidence or an SDK mismatch affects all
checks sharing the request. An incorrect citation fails its own check.

Each router scenario runs against the whole pool. The inventory injects
a retryable provider outage for tool calls, conversation history,
attachments, hosted search declarations and other retryable scenarios.
It checks ordered attempts, the serving member and the translated request
on each attempt. When an outage exhausts a full pool after one attempt,
a separate probe must show that the remaining members refuse the original
request before dispatch.

For routing, each eligible member serves as primary and at every reachable
fallback position. The inventory covers medium effort, omitted effort,
disabled thinking and other catalogue efforts available to the incoming API.
The strategy’s thresholds, scores and member bindings determine the eligible
pool. The attempt limit controls how many earlier hosts can fail. Members
below that limit can still serve when earlier credentials are unavailable.
The inventory uses one ordered set of predecessors for each position.
A group can qualify on a measurement only one sibling supports. Isolating
a member without a qualifying measurement must show the address is unavailable
with zero dispatches. When effort is omitted, a member measured only with
thinking off can serve only if every ready candidate has that restriction.
Those deployments have their own fallback order. The `effort` field and
check ID identify each additional ranking.

The SDK comparison also keeps negative controls for Messages with thinking
disabled. A sibling can make the group eligible even when the selected
deployment cannot disable thinking. That member must receive no request.
An isolated primary must refuse, and a retry can report an outage after
the earlier compatible attempts fail. These checks add no successful paths.

The [gateway reference](../../typescript/packages/gateway/src/compiled/parity/catalogue-reference.fixtures.mjs)
sends curl requests to a loopback gateway. Its upstreams replay sanitised
replies. Each embedded SDK receives the same inputs and provider exchanges
in memory, using the transport hooks in the table above. The tests control
credential availability and isolate routing state. No live services or
provider keys are needed. The tests compare provider requests, attempts,
fidelity decisions, serving deployment, tool results, stream events, usage,
disclosures and refusal causes. The gateway alone computes its administrative
fees. These cases compare hosted calls and usage where the SDK exposes them.

The verifier requires one result per ID per language. A precise refusal
before any incompatible dispatch can match. An absent reply leaves delivery
untested even if the requests agree. Missing required recordings, missing
or duplicate IDs, gateway assertion failures and SDK mismatches all fail
the comparison.
The report separates them from one another. Matching a replay cannot prove
live model quality or client behaviour.

The gateway replay can run while Rust builds. With eight or more workers,
Python and then Rust check the committed fixtures alongside the gateway
and TypeScript. For the catalogue comparison, Python and Rust split the
workers after the gateway has recorded the exchanges. CI
gives each half of the batches (`TOKEDEX_PARITY_HALF`) a runner of 16
cores, with five for Python and eleven for Rust. The gateway
distributes intact batches by estimated routing work. Rust balances
whole exchange files by size. Verification begins
after both drivers exit. A failed driver invalidates the report even if all
IDs arrived. Use `totalSeconds` for elapsed time because build and test
times overlap.

Use `goldens.json` for the committed fixture inventory and driver status.
In `summary.json`, `expected` counts logical catalogue checks and
`executions` counts their distinct runs per SDK. See `timings.json` for
elapsed time. When CI runs the two parts in separate steps, the committed
fixture timings are in `golden-timings.json`. The
`details/` pages group results by target, API and policy. `links.json`
maps each executed scenario ID to its page and anchor. The runner removes
temporary HTTP exchanges and credential fixtures. Only the report directory
is suitable for sharing.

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
- Each SDK driver refuses a corpus with a golden that was not written from the
  case file beside it, or authorities taken from another catalogue than the
  installed one.
