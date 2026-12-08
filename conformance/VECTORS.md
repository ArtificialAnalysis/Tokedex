# Conformance vector JSON shape

Current TypeScript compiled host vectors and the control-event schema live under
`vectors/ts-compiled/` and `schemas/ts-compiled/`. The exporter preserves the
frozen pre-verifier `config-store/store.json`. The SDK vectors, which cover the
namespaced `chat` shortcut, remain active and unchanged. The TypeScript SDK's
`Router` now serves compiled authority; no shared vector covers it yet.


This documents the JSON emitted under `conformance/vectors/` by the TypeScript
exporter (`typescript/packages/_test-suite/src/export-conformance.ts`). The
TypeScript provider contract fixtures are the **source of truth**; the exporter
lifts them into language-neutral JSON so the Rust, Go, and Python ports stay
byte-faithful. Do **not** hand-edit the generated JSON — change the
fixtures and re-run the exporter:

```sh
cd typescript
pnpm export:conformance
```

Each file is a Vitest file snapshot of `export-conformance.test.ts`, so
`typescript.yml` fails a pull request whose vectors are stale, and the command
above (`vitest run --update` on that test) rewrites them.

## Layout

```
conformance/vectors/
  index.json                      top-level manifest (providers + their suites)
  <provider>/
    index.json                    { provider, suites: [...] }
    base.json                     always present
    vision.json                   if the provider declares `vision`
    streaming.json                if `streaming`
    tool-streaming.json           if `toolCalling` + `streaming`
    structured.json               if `structuredOutput`
    multiple-system.json          if `multipleSystemMessages`
    parallel-tools.json           if `parallelToolCalls`
    reasoning.json                if `reasoning`
    cache-control.json            if `cacheControlHints`
    tool-result-images.json       if `toolResultImages` fixtures supplied
    tool-call-signature.json      if `toolCallSignature` fixtures supplied
    video.json                    if `video` fixtures supplied
  json-schema/
    strict-patch.json             JSON-Schema strict-patcher goldens
  config-store/
    store.json                    FROZEN pre-verifier store shape (see below)
  access-token/
    token-v2.json                 access-token v2 grammar: parse, checksum, verifier cases
  aws-event-stream/
    frames.json                   AWS event-stream frames: Bedrock chunk and exception shapes, every header type, refusals
  aws-sigv4/
    aws-suite.json                AWS SigV4 signing cases: AWS's published suite plus botocore-signed Bedrock shapes
  tenant-slots/
    grammar.json                  tenant endpoint slot templates: rendered origins and refusals
  provider-routing/
    header-grammar.json           provider id lists: the pin and order headers and their SDK options
    order.json                    the effective provider order of one Group: caller order, pin, bound continuation
    follow-up-turn.json           which requests are follow-up turns, canonical and per dialect
    follow-up-retry.json          the in-place retry decision after one failed native call
    retry-after.json              a provider's Retry-After value as milliseconds to wait, or none
  vertex/
    host-rows.json                the reviewed Vertex AI host rows, profile and reserved key, which Python and Rust copy
  snowflake/
    host-row.json                 the reviewed Snowflake Cortex Chat row, profile and reserved names, which Python and Rust copy
  snowflake-keypair-jwt/
    claims.json                   Snowflake key-pair JWT: exact claims, fingerprint and openssl signature for a fixed key, and refused requests
  ts-compiled/control-events/
    events.json                   control-event envelope goldens (valid, invalid, status)
    user-management.json          User Management's actors, security events and vocabulary
  observability/
    console-otlp.json             `AA_ROUTER_CONSOLE_*` OTLP env golden
    otlp-behavior.json            privacy-bounded OTLP span behavior golden
    default-enablement.json       global observability switch (default-ON) golden
    request-opt-out.json          per-request `x-aa-trace` opt-out golden
    read-dtos.json                observability read-API DTO goldens (user management off)
  user-management/
    observability-read-dtos.json  attributed observability read DTOs and CSV (user management on)
  sdk/
    index.json                    { suite: "sdk", files: [...] }
    model-parse.json              namespaced "provider/model" parse cases
    input-validation.json         prompt-XOR-messages + providerConfig field cases
    normalization.json            prompt→messages + SDK-field-stripping canonical form
  run/
    index.json                    { suite: "run", files: [...] }
    behavior.json                 scripted multi-step results + classified errors
    terminal-output.json          two-phase output-schema results + classified errors
    stream-events.json            typed run-event order, results, failures + cancellation
  gateway-dialects/
    index.json                    { suite: "gateway-dialects", files: [...] }
    tool-call-signature.json      per-dialect ToolCall.signature wire⇄IR pins
  openai-chat/
    content-parts.json            `file` video + `input_audio` wire→IR pins + tool rejections
  verifier-root/
    normalization.json            root-normalisation rule (HAND-AUTHORED)
  credential-envelope/
    aad-canonicalization.json     AAD + encryption-context bytes (HAND-AUTHORED)
    sealed-envelope.json          TS-sealed envelopes every port must OPEN
                                  (CANON-EMITTED — see below)
```

### Which vectors MUST be single-sourced, and which may be co-located literals

The repo has two shapes of cross-language vector, and for a long time nothing
recorded why they are treated differently. The rule:

> **A vector that pins an EXPECTED VALUE may live as a literal in each language.
> A vector that pins a CASE SET must be single-sourced in `conformance/vectors/`.**

The reason is what happens when a copy drifts:

- **Expected-value vectors** (a known-answer digest: fixed root, fixed token, one
  pinned output).
  If one language's literal drifts, that language's implementation still produces
  the canon value and **its test goes red**. Drift is self-revealing. The residual
  foot-gun is a human regenerating the literal *from the port* instead of from TS,
  which is why those files carry loud comments about it.
- **Case-set vectors** (a table of inputs with outcomes:
  `verifier-root/normalization.json`).
  A missing case asserts nothing, so **nothing goes red, ever**. Coverage silently
  diverges while all three suites stay green. Identical ordering and wording across
  the copies makes drift eye-visible to a reviewer, which helps — but it does not
  fail a build, and the verifier-root work established empirically that it does not hold: three case
  tables written in one sitting, in the same order, had already diverged within
  hours (the root-file-NUL case was pinned in Rust and Python and absent from
  canon).

So the split was never really "config-store vs auth" — it tracks value-vector vs
case-vector, and the two families happened to line up with it. The auth family is
now intentionally mixed on that basis:

| Vector | Shape | Form |
| --- | --- | --- |
| `verifier-root/normalization.json` | case set | single-sourced JSON |
| `credential-envelope/aad-canonicalization.json` | case set | single-sourced JSON |
| `credential-envelope/sealed-envelope.json` | expected value, **canon-emitted** | single-sourced JSON |
| `access-token/token-v2.json` | case set | single-sourced JSON |
| `aws-event-stream/frames.json` | case set, **hand-authored**, checked against botocore's parser | single-sourced JSON |
| `aws-sigv4/aws-suite.json` | case set, **hand-authored** from AWS's suite and botocore | single-sourced JSON |
| `tenant-slots/grammar.json` | case set, exported from `provider-configuration/src/tenant-slots.fixtures.ts` | single-sourced JSON |
| `provider-routing/header-grammar.json`, `order.json` | case sets, exported from `engine/src/provider-order.fixtures.ts` | single-sourced JSON |
| `provider-routing/follow-up-turn.json`, `follow-up-retry.json` | case sets, exported from `engine/src/catalogue/follow-up-retry.fixtures.ts` | single-sourced JSON |
| `provider-routing/retry-after.json` | case set, exported from `core/src/provider-utils/retry-after.fixtures.ts` | single-sourced JSON |
| `vertex/host-rows.json` | reviewed rows, exported from `provider-configuration/src/vertex-hosts.ts` | single-sourced JSON |
| `snowflake/host-row.json` | reviewed row, exported from `providers/openai-compatible/src/hosts.ts` | single-sourced JSON |
| `snowflake-keypair-jwt/claims.json` | case set, **hand-authored**; fingerprint and signature computed with openssl over `fixtures/snowflake-keypair-jwt/test-key.der`; its `keys` pin the key contract (2048, 3072 or 4096 bits, exponent 65537, rsaEncryption) with disposable fixture keys, the accepted one signed with openssl | single-sourced JSON |

### `verifier-root/normalization.json` is NOT exporter-generated

Every other file here is emitted by `export-conformance.ts` from TS fixtures, and
the rule above ("do not hand-edit the generated JSON") applies to them. This one
is an exception (the other is `credential-envelope/aad-canonicalization.json`,
below): it is a hand-authored SPEC, edited directly, and the exporter does not
know about it. Editing it is the supported way to change the vector. Neither
hand-authored file appears in `index.json` — that manifest is exporter-generated,
so an entry there would be wiped on the next export.

It carries the verifier-root normalisation rule — trim only U+0009/000A/000D/0020
from the ends, reject any other whitespace or control character, then require 64
lowercase hex — as `accepted` / `rejected` / `malformedOverrides` case tables read
by `typescript/packages/gateway/src/auth/verifier-root-normalization.test.ts`.

Two conventions in it are deliberate and worth keeping:

- **Codepoints are integers, never literal characters.** The vector is *about*
  invisible characters; a raw U+FEFF in JSON is indistinguishable from nothing in
  every editor and diff, so a whitespace cleanup could silently delete the case
  under test. Ports rebuild them with `String.fromCodePoint` / `char::from_u32` /
  `chr`.
- **`envPathUnsupported` declares a per-language exemption in the DATA.** Rust
  cannot drive a NUL through the environment override (`std::env::set_var` panics;
  a POSIX environment block cannot hold one). Declaring it here makes the
  exemption visible to every port instead of being a silent skip inside one
  language's test file. Every case still runs through the root *file* everywhere.

`stored` is the digest TypeScript produced for `token` under `root`, and it
predates the rule change — it is the literal the virtual-key vector already pinned
for the unpadded root. The accepted cases asserting it are therefore the
digest-preservation *check*, not an argument for it.

### `credential-envelope/aad-canonicalization.json` is NOT exporter-generated either

The second hand-authored SPEC vector, and the one with the sharpest consequence
attached: it pins the **exact bytes** of the credential-envelope AAD and of the
KMS encryption context. The AAD is bound into the AEAD authentication tag, so
these bytes are the on-disk format. **If an `expectedHex` in this file changes,
every stored envelope becomes permanently undecryptable** — there is no
migration, because you cannot open an envelope to rewrap it. The only legal way
to change the encoding is to mint a NEW domain label.

It exists because both canonicalizations used to be `JSON.stringify` of a sorted
map. That made each runtime's JSON encoder the cryptographic
protocol, and the three do not agree: Python's `json.dumps` inserts a space after
`,` and `:` — which diverges on **every** context, not just exotic ones — and
escapes non-ASCII by default; `serde_json` matches neither. The replacement is
length-prefixed binary with no delimiters and no escaping, so there is nothing
left for a runtime to have an opinion about. The rule: *a cryptographic input
must not be normalised by a runtime-defined character class — nor serialised by a
runtime-defined encoder.*

The file's `encoding` block is normative and pins each thing a port could answer
differently: field set and ordering, UTF-8, length/delimiter encoding, integer
representation and range, empty-vs-missing, Unicode normalisation (**none**,
stated because "none" is a decision), unknown-field **rejection**, key ordering,
and the two independent versions (domain label = the encoding, `schemaVersion`
field = the payload).

Read by:

- `typescript/packages/credential-envelope/src/aad.test.ts` (canon)
- `python/tests/credential_envelope/test_aad_vector.py`
- Rust: **no consumer yet**. The vector landed BEFORE any
  port existed, which was the entire point: a port author's job is to make these
  hexes come out, not to re-derive them.

Three conventions, all deliberate:

- **Codepoints are integers, never literal characters** — same rule and same
  reason as `verifier-root/normalization.json`. Every string is an array of
  parts: a printable-ASCII literal chunk, or an integer codepoint.
- **`expectedHex` was emitted through the real TypeScript implementation**, so
  the pins are byte-faithful to shipped behaviour rather than hand-computed. That
  alone would only prove self-consistency, so the canon test also **decodes the
  baseline frame field by field from the written spec** — the vector is anchored
  to the documented rules, not only to itself.
- **`orderIndependence.unsupported` declares a per-language exemption in the
  DATA**, the same move as `envPathUnsupported`: a port whose AAD type is a fixed
  struct (Rust) cannot express "the caller supplied the fields in another order",
  so it says so here rather than skipping silently inside one test file.

### `credential-envelope/sealed-envelope.json` is CANON-EMITTED, a third category

Neither exporter-generated nor hand-authored. It holds real envelopes **sealed by
the TypeScript canon** and committed, so every port can prove the property the
OSS release is actually gated on: *an envelope sealed by one language opens in
another.*

It exists because `aad-canonicalization.json` cannot prove that on its own. That
vector pins the bytes that go **into** the AEAD tag; this one pins the entire
stack built on top of them — AES-256-GCM, the DEK wrap, HKDF-SHA256 over the
canonical encryption context, the base64 storage shape, the camelCase stored
keys, and the rewrap path. **A port that reproduces every `expectedHex` and still
derives its wrapping key differently passes the AAD vector and fails this one.**
That gap was not hypothetical: it is the whole space between "my encoder agrees"
and "my gateway can read the row yours wrote".

Why it is committed rather than generated at test time: a port's suite must not
need a Node toolchain to run, and — more importantly — a generated fixture would
silently degrade into testing a port against **itself** the moment the generation
step started using the port. The ciphertext here can only have come from TS, and
nothing in a port's suite can regenerate it.

Conventions:

- **Codepoints are integers**, same rule as the two hand-authored vectors. The
  AAD is deliberately awkward (a precomposed U+00E9, an astral U+1F600) so the
  case exercises the length-prefixed encoding rather than pure ASCII.
- **Two positive cases**: `sealed_v1`, and `rewrapped_v2` — the same envelope
  after a KEK rotation. `rewrapped_v2` pins that a re-wrap leaves the customer
  ciphertext and nonce **byte-identical** while `wrappedDek`/`kekVersion` move,
  which is what makes the rotation walk a metadata update instead of a
  re-encrypt of every credential.
- **`mustReject` cases name the EXPECTED ERROR TYPE**, not just "it fails". A
  corrupted ciphertext must raise the decryption error and a forged `kekVersion`
  the not-authentic error, and each case asserts the *other* type was NOT raised.
  The two drive opposite operational responses — retry-and-alarm-on-the-blob
  versus "a stored row was rewritten, never retry" — so a port that collapses
  them into one type would pass a looser test and lose the signal.
- **The wrapper is a dev-seeded `InMemoryKeyWrapper`** and the seed is in the
  file. That is safe only because it is a test double: the vector's `wrapper`
  block spells out the derivation a port must reproduce
  (`SHA-256(seed || "tokedex/in-memory-kek/v" + N)`, then HKDF), and says in
  as many words that this is never a production custody mode.

**Regenerating**: re-run the generator described in the file's `generator` field
against the TS canon. Never hand-edit a byte — an edited blob is simply
unopenable, and the failure will present as a port bug in whichever language
reads it next.

Read by:

- `python/tests/credential_envelope/test_cross_language_vector.py`
- Rust: **no consumer yet**.
- TypeScript: it emitted these, so a TS-side consumer would only re-assert
  self-consistency. The value is entirely in the OTHER two languages reading it.

Providers: `openai`, `anthropic`, `google`, `local-llm` (the last lifted from
the `openai-compatible` package's contract fixtures), and `amazon-bedrock` (the
Bedrock Converse client's). Bedrock's `streaming.json` and `tool-streaming.json`
carry `streamFraming: "aws-event-stream"`: their bodies are still SSE-notation
records (`event: <type>` and `data: <payload>`, separated by a blank line), and
a runner sends each record as one AWS event-stream message under
`application/vnd.amazon.eventstream`. The message carries `:event-type <type>`,
`:content-type application/json` and `:message-type event`, or, for
`event: exception <type>`, `:exception-type <type>`, `:content-type application/json` and `:message-type
exception`.

## Conventions

- **Subset match.** Fields named `*Subset` (`nativeRequestSubset`,
  `expectedResponseSubset`) are partial: every key present MUST be equal on the
  actual value; keys absent from the fixture are NOT asserted (the
  implementation may add extra keys, e.g. `stream: false`). A helper —
  `assert_json_subset(actual, expected)` in the Rust test-suite — implements
  this: recurse objects key-by-key, compare arrays element-wise, primitives by
  equality.
- **Full match.** `nativeResponse`, `expectedParsed`, `expectedToolCalls`,
  `expectedReasoning` are recorded values matched as given (`expectedReasoning`
  asserts only the fields it pins — see below).
- **Bytes.** A canonical `{ type: "bytes" }` binary source serializes its
  `data` as an **array of byte values** (e.g. `[72, 105]`) — the IR for Rust
  `Vec<u8>`. Base64-encoding happens at the wire boundary, not here.
- **Regexes.** `base64WireMarker` is a regex **source string** (no slashes /
  flags); recompile it in the target language.
- **SSE bodies** are recorded verbatim as raw strings (`\n`-joined records,
  including the trailing blank lines and any `event:` lines).

### Guarding the cases themselves

The cases assert behavior; **something has to assert the cases**. A case that
pins a documented decision can be dropped or renamed by a later exporter edit,
the guarantee evaporates, and every suite in every language stays green — the
decision is silently un-pinned. So:

> **Any case that pins a documented decision MUST appear in its port's
> required-case-names list.** A case that is only coverage breadth need not.

This is the rule to follow when adding a case: if it exists because some
behavior was *decided* and must stay decided, name it; if it exists to widen
input coverage, leave it out of the list. The list is semantic — it says *this
decision must remain pinned* — so it fires only when that is actually violated.
Worked examples: `observability/request-opt-out.json`'s `per-app-default-off-*`
pair and `global-off-truthy-header-cannot-force-on` (design decision §4.5.1),
asserted present in TypeScript by the `observability/request-opt-out.json`
describe-block in `observability-recorder.test.ts` and in Python by the
observability assertions in `tests/conformance/test_vectors.py`.

**Do not assert exact case counts, and do not assert a numeric floor.** There are
two failure modes and only one needs a guard. *Silent un-pinning* is the
dangerous one, and the names list is its correct guard. *Silent expansion* — canon
gains cases a port never exercises — is already prevented by iterating `cases[]`,
which every behavioral consumer does; a count catches nothing extra there, and in
the generating language (TypeScript) it is self-fulfilling, since the assertion
reads the file the exporter just wrote. A count's only reliable effect is failing on
every intentional addition, which discourages adding cases — the opposite of what
this tree wants. A numeric floor is the same idea in weaker, less legible form.

The file-level analog one level up is different and stays: Python's
`declared == committed` manifest guard asserts that every vector file the loaders
declare is actually committed, which no amount of case iteration would catch.

**Scope: this addresses consumers that iterate `cases[]` behaviorally.** A
**loader smoke test** — one that only proves the public loader returns a
populated, non-truncated collection and deliberately does *not* iterate — is a
different job, and the reasoning above does not cover it: there is no iteration to
make a count redundant. Such a test still should not use an exact number, because
that reintroduces the same friction for the same non-benefit. Use whichever of
these fits:

- a **required-case-names** subset, when the family has decision-pinning cases to
  name (`{case.name for case in behavior.cases} >= {...}` for `run/behavior`); or
- a **semantic non-emptiness check** that asserts something only a real, complete
  load could satisfy — e.g. `any(case.expected is None for case in console.cases)`
  for `observability/console-otlp`, which proves the loader parsed the
  no-console-config case rather than merely returning *n* rows.

A family whose owner has not yet named its decision-pinning cases may legitimately
end up with **no case-level guard at all**. That is an acceptable interim state:
naming which cases pin a decision is the decision owner's call, and an exact count
is not an acceptable placeholder for it. If you find a family in that state, do not
"repair" it by adding a count — either supply names, add a semantic check, or leave
it.

> **Pre-existing exceptions, tracked but PARKED — not precedent.** This convention
> arrived with default-on observability and is **not yet applied tree-wide**. Four exact-count
> assertions predate it and are still in
> `python/tests/conformance/test_vectors.py` — `len(console.cases)` for
> `observability/console-otlp`, plus one for each of the three `run/` families.
> They are *not* going to be cleaned up soon: rationalizing them is a separate task,
> which is **parked and explicitly not to be picked up on the observability branch**,
> because sweeping other families' tests as a side effect of an unrelated ticket is
> worse than the inconsistency. It is also not a uniform deletion: `console-otlp`
> and `run/behavior` each already carry a semantic check or a names list beside the
> count and could drop it today, while `run/terminal-output` and
> `run/stream-events` have neither and would be left asserting nothing, so those
> two need a replacement line written first.
>
> So: the rule above governs **new and changed** guards. Do not treat those four as
> precedent, and do not add more.

Anything in this section that describes the state of a *specific* test file is true
only of the branch it was written on; the **rule** is what is durable. If the two
disagree, trust the code and fix the prose.

Pin an invariant where it is **declared**, not only where it is observed. A
default value that carries meaning (e.g. Python's
`ObservabilityContext.trace_enabled` defaulting to `None`, which is what keeps the
direct-SDK lane recording metadata) should be asserted at the declaration, so
regressing it fails at its source instead of surfacing layers downstream as a
missing span.

## `base.json`

Every provider. The non-streaming round-trip plus the error taxonomy.

| field | meaning |
|---|---|
| `wire.modelInWireBody` | `false` ⇒ model is in the URL path, not the body (Google). |
| `wire.wireMessagesKey` | the history array key on the wire (`messages`, or `contents` for Google). |
| `request` | canonical `ChatRequest`. |
| `nativeRequestSubset` | native wire body the translator must produce (subset). |
| `nativeResponse` | recorded happy-path native response (fed to the mock transport). |
| `expectedResponseSubset` | partial canonical `ChatResponse` to assert. |
| `negative[]` | error-classification cases (below). |

Each `negative[]` entry: `{ case, response: { status, headers?, body }, expected }`.
The `expected` is the classified `RouterError`:

| case | expected |
|---|---|
| `auth401` | `{ kind: "Provider", subkind: "Authentication", statusCode: 401 }` |
| `rateLimit429` | `{ kind: "Provider", subkind: "RateLimit", statusCode: 429, retryAfterMs? }` |
| `contextOverflow` | `{ kind: "Provider", subkind: "ContextWindowExceeded" }` |
| `untypedBadRequest` (Anthropic only) | `{ kind: "Provider", subkind: "BadRequest", statusCode: 400 }`: a 400 with no Messages error type stays a bad request, whatever its prose |

`retryAfterMs` is `round(Retry-After-seconds × 1000)` and is present only when
the recorded response carries a `Retry-After` header the parser can read (a
blank, negative or malformed value counts as none). (Mapping authoritatively
mirrors `_test-suite/src/run-base-contract.ts`.)

## Capability suites

| file | key fields |
|---|---|
| `vision.json` | `request` (image-bytes), `nativeResponse`, `base64WireMarker` (regex source the wire body must match — proves bytes were base64-encoded). |
| `streaming.json` | `request`, `basicStreamingSseBody`, `midStreamErrorSseBody` (one valid delta then a mid-stream failure). Optional `midStreamErrorExpected` (`{ subkind, message }`): when present, the runner asserts the caught error's classification and its client-authored message **byte-exactly** — mid-stream sites DROP upstream prose for a fixed string, and every port must emit the SAME string (the drift class that produced the Rust anthropic/openai-compatible wording divergences this pin closes). |
| `tool-streaming.json` | `request`, `toolCallStreamingSseBody` (fragmented tool-call deltas to accumulate). Optional `expectedToolCalls` (`[{ id, name, arguments, signature? }]`): when present, drive the SSE through the shared stream accumulator and assert `snapshot().toolCalls` — Google supplies it to pin the complete streaming `ToolCallDelta.signature → ToolCall.signature` path. |
| `structured.json` | `request` (carries `responseFormat.jsonSchema`), `nativeRequestSubset`, `nativeResponse`, `expectedParsed` (object after `JSON.parse(response.text)`). |
| `multiple-system.json` | `request` (2+ system msgs), `nativeRequestSubset`, `nativeResponse`. |
| `parallel-tools.json` | `request`, `nativeResponse` (2+ tool calls), `expectedToolCalls` (`[{ id, name, arguments }]`, order-preserving). |
| `reasoning.json` | `request`, `nativeRequestSubset`, `nativeResponse`, `expectedReasoning` (assert only the present fields: `reasoning`, `reasoningSignature`, `reasoningOutputTokens`, `outputTokens`; when both reasoning+output tokens pinned, `reasoningOutputTokens ≤ outputTokens`). |
| `cache-control.json` | `request`, `nativeResponse`, `expectedWireMarkers` (substrings that MUST appear in the wire body after `applyCacheBreakpoints` and be absent without it). |
| `tool-call-signature.json` | `request` (assistant turn carrying a signed tool call), `nativeRequestSubset` (proves the emitted `functionCall` regains its sibling `thoughtSignature` — the WRITE/round-trip fixed point), `nativeResponse` (a `functionCall` with a sibling `thoughtSignature` — the READ source), `expectedToolCalls` (`[{ id, name, arguments, signature }]`). Gemini per-call thought signature stored/emitted verbatim (base64, no decode). Google only. |
| `tool-result-images.json` | `cases[]` (each `{ name, request, nativeRequestSubset }`) + optional `base64WireMarker`. Multimodal (`text` + `image`) tool-result encode. Native providers pin the inline image shape: anthropic `tool_result` blocks, with its base64 data pinned inline in `nativeRequestSubset` (no marker); google a `functionResponse` carrying its call's `id`, followed by each image as a sibling `inlineData` part, plus a `base64WireMarker`. When text follows an image, the google `result` is a placeholder and every part follows in order; an unsigned replayed turn puts Gemini's skip-validator placeholder on every call. The OpenAI-wire family (openai/local-llm) pins the RELOCATION — a placeholder on the `tool` message, then one `user` message after the tool run holding each call's images under a label in call order, joined by the next user message; a result with text after an image goes there whole and in order between an opening and a closing line (no `base64WireMarker`; the data: URL is pinned in `nativeRequestSubset`). Each `case.request` runs through the translator and its wire body must subset-match `case.nativeRequestSubset`. Case names are stable and shared across ports. |
| `video.json` | `cases[]` (each `{ name, request, nativeRequestSubset }`) + optional `base64WireMarker`. This suite pins **Google user-video encoding** (`bytes`/`base64` → `inlineData { mimeType, data(base64) }`, `url` → `fileData { mimeType, fileUri }`). Cases: `bytes_video` (proves `inlineData` + supplies the Google `base64WireMarker`), `url_video` (proves `fileData`). Each `case.request` runs through the public provider path and its wire body must subset-match `case.nativeRequestSubset`. Case names are stable and shared across ports. The suite is selected by fixture presence; modality admission, reviewed compatible-host carriers, per-clip controls and tool-content restrictions have separate tests. |

## `run/`

The run suite is authored as scripted provider responses and tool outcomes, then
executed through the real TypeScript core to generate expected results.

- `behavior.json` pins the schema-less buffered loop, replayable messages,
  usage aggregation, sequential tools, step budgeting, and classified tool and
  configuration failures.
- `terminal-output.json` pins the portable two-phase output-schema algorithm.
  Its input carries a language-neutral JSON-Schema fixture; each port adapts
  that fixture to its native schema abstraction before calling `run`. The
  `requests` projection proves agent calls retain user tools and omit
  `responseFormat`, while the finalization call has no user tools and carries
  the schema. Error goldens distinguish `StructuredOutput/InvalidJson` from
  `StructuredOutput/SchemaValidationFailed` without pinning language-specific
  parser diagnostics.
- `stream-events.json` pins the `RunEvent` union and exact observable order for
  deltas, assembled tool calls, sequential execution, completed steps, terminal
  results, cancellation, and failures. Stream scripts carry canonical
  `ChatDelta` values, including fragmented/interleaved tool arguments. Expected
  error events deliberately project stable error identity fields and omit
  language-specific messages and causes. Response IDs are normalized by step so
  ports need not share a UUID generator.

The run manifest lists all three files.

## `gateway-dialects/tool-call-signature.json`

The **gateway-dialect** lane. Everything above pins what an implementation says
to a real *provider* API; this pins what the gateway puts on the wire for **our
clients**, and what it reads back when a client echoes it — on all three server
dialects (`openai-chat`, `responses`, `anthropic`).

Subject: the provider-neutral **`ToolCall.signature`** (an opaque per-call
signature a provider requires back on replay; today only Google/Gemini mints
them, and Gemini thinking models 400 a turn-2 replay that drops it). The wire
homes are frozen — changing one is a cross-language wire break:

| dialect | wire home |
|---|---|
| `openai-chat` | `tool_call.extra_content.google.thought_signature` |
| `responses` | `function_call` item `.extra_content.google.thought_signature` |
| `anthropic` | `tool_use` block `.signature` (NOT `extra_content` — it reuses Anthropic's own `thinking.signature` precedent) |

Top-level fields: `meta` (the gateway-minted egress envelope `{ id, model,
created }` each port passes to its `encodeResponse` — the recorded wire objects
assume exactly these values), `signature` (the opaque value used by every signed
case, verbatim base64, never decoded), and `dialects[]`.

Each `dialects[]` entry carries `dialect`, `signatureWirePath`,
`toolCallWirePath` (where the wire tool-call object sits in the encoded
response), `echoShape` (how a client replays it), and three `cases[]`:

| case | pins |
|---|---|
| `signed_survives_wire_to_ir_to_wire` | egress emits the dialect's signature key; echoing that exact wire object back restores `ToolCall.signature` verbatim — a **fixed point**. |
| `unsigned_emits_no_signature_key` | the emitted wire tool-call object carries **no** signature key at all — byte-identical to the wire before per-call signatures existed. |
| `empty_signature_is_absent_in_both_directions` | an **empty-string** signature is ABSENT: egress emits the same key-less object as the unsigned case, and an ingress object carrying an explicit `""` decodes to an IR tool call with no `signature`. |

Each case has two halves:

| field | meaning |
|---|---|
| `egress.response` | canonical `ChatResponse` handed to `encodeResponse` with the shared `meta`. |
| `egress.expectedToolCallWire` | **FULL match** (NOT a subset) of the emitted wire tool-call object at `toolCallWirePath`. Full match is the point: it is what makes the unsigned/empty cases a byte-identical-wire pin — an extra key such as `signature: ""` must fail. |
| `ingress.wireRequest` | a complete dialect request body carrying that wire tool-call object, fed to `decodeRequest` as-is. |
| `ingress.expectedToolCalls` | the IR tool calls `decodeRequest` must produce, projected as `{ id, name, arguments, signature? }` — `signature` present **only** when non-empty. |

Note `arguments` differs by dialect and that is correct, not drift: the
OpenAI-family dialects keep the raw JSON **string**, the Anthropic dialect keeps
the parsed **object**. The values are recorded from the real codecs.

**The presence rule this suite locks (normative, all dialects, both
directions):** a signature exists iff it is a **non-empty string**. `undefined`,
`null`, `""` and any non-string all mean ABSENT — nothing is emitted and nothing
is read back. `""` is deliberately not a distinguishable "empty signature".

Emitted through the real TS codecs by `exportGatewayDialectVectors` in
`packages/_test-suite/src/export-conformance.ts`, so the expectations cannot
drift from shipped behavior. A port needs only its `encodeResponse` /
`decodeRequest` plus the documented `toolCallWirePath` — nothing TypeScript-
specific is encoded in the file. Consumed by TS at
`packages/codecs/src/gateway-dialect-conformance.test.ts`. Referenced from the
top-level `index.json` as `gatewayDialects`.

Streaming is deliberately out of scope here (the frame vocabulary is per-dialect
and would over-fit the file); the streaming identity/opening-frame behavior is
pinned per language by unit tests.

## `provider-routing/`

The shared provider order and follow-up retry contract. Each file is a case
set whose expected values are written by hand in the engine's
`*.fixtures.ts` files, never computed by the exporter, so a port and the
TypeScript engine are held to the same table. Provider and deployment ids are
invented. Refusal cases assert only that a value is refused (and, in
`order.json`, which header the refusal names), never a message: ports check a
list's length and its ids in different orders.

- **`header-grammar.json`.** `headers` names the two headers whose values are
  provider id lists. Each case's `input` is either a `header` value, which is
  split on commas with each id trimmed, or a `list`, the typed SDK option,
  whose items are taken as given. `expected` is `{ids}` in first-seen order or
  `{refused: true}` (`400 invalid_request`, `param` naming the header). A case
  binds both headers unless its `headers` lists one: the order header trims
  only space and tab, while the pin keeps its older Unicode trim, so the
  no-break-space case binds the order header alone. A port whose option type
  holds only strings skips the list cases with non-string items.
- **`order.json`.** One call over one DeploymentGroup: `members` (deployment
  and provider ids, in base order), `known` (the providers of the host's
  configuration), the parsed `order` and `pin` (or null) and the deployment a
  stored `continuation` is bound to (or null). `expected` is the
  `deployments` the call tries, in order, or `{refused, param}`:
  `unknown-provider` is `400 invalid_request`, `provider-not-served` is
  `422 provider_not_served`.
- **`follow-up-turn.json`.** `canonical[]` gives the canonical request fields
  the predicate reads (`input`, `previousResponseId`, `conversation`,
  `instructions`) and `continuation: true` for a call resuming a serving
  receipt, a continuation lease or restored tool custody. `dialects[]` gives,
  per client dialect, public request bodies to decode with that dialect's own
  public request decoder first; a Gemini case's `model` is the request path's.
  `expected` is whether the request is a follow-up turn.
- **`follow-up-retry.json`.** After one failed native call: the `operation`,
  whether the request is a `followUp`, the Group strategy's `policy` (its
  `followUpRetry`, or null), `triesOnDeployment` and `nativeCalls` (each
  counting the failed call), whether a stream had `committed`, the
  `remainingMs` before the deadline (or null), and the `failure` (the engine's
  failure `class` or null, and the `statusCode`, `subkind`, `credentialFault`,
  `signedStateRejected` and `retryAfterMs` the decision reads).
  `maxNativeCallsPerRequest` is the request-wide cap. `expected` is
  `{action: "retry", waitMs}` or `{action: "move-on"}`.
- **`retry-after.json`.** A provider's `Retry-After` header value, read at
  `now` (milliseconds since the epoch). `expectedMs` is the wait it asks for:
  unsigned decimal seconds rounded to the millisecond, or an HTTP date
  (IMF-fixdate, RFC 850 or asctime, case-sensitive, GMT) counted from `now`,
  0 when already past. A blank, signed, exponent or otherwise malformed value,
  and a missing header (`null`), is no `Retry-After`: `expectedMs` is `null`
  and the backoff applies. `retryAfterMs.cases` read Anthropic's
  `retry-after-ms` header with the same unsigned decimals, as milliseconds.

## `openai-chat/content-parts.json`

The dialect-ingress lane for OpenAI Chat multimodal **user content parts**
beyond `text`/`image_url`: `file` parts carrying a base64 **video**
data URL and `input_audio` parts.

- `successCases[]` pin `wirePart` → `canonicalPart` exactly: a `video/` data
  URL becomes a canonical video part, and `input_audio.format` maps `wav` →
  `audio/wav`, `mp3` → `audio/mpeg` (nothing else is accepted). TypeScript
  also decodes other non-audio, non-video `file` data URLs, in user and tool
  messages, to a canonical file part; no vector pins that yet because the Python and Rust
  ports still refuse them.
- `errorCases[]` pin the **exact error strings**, including the tool-content
  boundary: tool results have no OpenAI Chat wire contract for audio/video, so
  a video `file` or an `input_audio` part in a `role: "tool"` message (marked
  with `role: "tool"` on the case) is rejected with
  `unsupported tool content part type "<type>"`.

This is a case-set vector (see the case-set rule above), so it is single-sourced
here. Emitted by `exportOpenAiChatContentPartVectors` in
`packages/_test-suite/src/export-conformance.ts` — the canonical parts and
error strings are recorded through the real TS `openai-chat` codec, so the
expectations cannot drift from shipped behavior. Consumed by
`packages/codecs/src/openai-chat/decode-request.test.ts` (TS),
`python/tests/codecs/openai_chat/test_decode_request.py`, and the
`shared_content_part_conformance_vectors` test in
`rust/crates/tokedex-codecs/src/openai_chat/decode_request.rs`. Referenced
from the top-level `index.json` as `openAiChatContentParts`.

## `json-schema/strict-patch.json`

The **highest-fidelity-risk** artifact: the Rust `schemars` + strict-patcher
must reproduce these. Two arrays:

### `cases[]` — end-to-end goldens

`{ name, description, input, expected: { jsonSchema, strictCompatible } }`.

`input` is the raw `z.toJSONSchema` output (the `openapi-3.0` target, output
form, without the safe-integer bounds Zod adds to `.int()`). `expected`
is the full strict-patch result. Because `z.toJSONSchema` already emits
closed objects, `input` and `expected.jsonSchema` are often identical here — the
useful contract is **`expected.jsonSchema`**: the Rust port defines the
equivalent type, runs `schemars` + its strict-patcher, and must produce this
exact schema.

### `patcherCases[]` — generator-agnostic pure-transform vectors

`{ name, description, input, expected: { jsonSchema, strictCompatible } }`.

These `input`s are **open** JSON schemas (complete `required`, but no
`additionalProperties` — the shape `schemars` actually emits) fed through the
**real** TypeScript transform. Feed `input` directly to the Rust strict-patcher
(`strict_patch(Value) -> (Value, bool)`); it must emit `expected` byte-for-byte.
This exercises the branches `cases[]` cannot: adding `additionalProperties:
false`, recursing into nested objects / array items, stripping top-level
`$schema`, and refusing to patch incompatible shapes (partial `required`,
`additionalProperties: true`, `$ref` siblings) — leaving them untouched with
`strictCompatible: false`.

## `config-store/store.json` — FROZEN

This pre-verifier store is no longer regenerated. It retains plaintext
`server.masterKey`, `server.basicAuth` and `virtualKeys[].key` fields. The
TypeScript compiled gateway tests use it to verify rejection of the retired
configuration shape. Current store goldens use verifier-only credentials. Keep
the fixture while those tests use it; it has no manifest entry.

## `credential-redaction.json`

The **rotating-resolver redaction** vectors — one row per provider
family, consumed by every language's rotating-resolver harness (the TS
`rotating-credential-redaction` tests, the Rust `tokedex-test-suite`
`run_rotating_resolver` harness, and Python's
`tests/providers/test_credential_scrub.py`). A rotating key resolver must be
consulted exactly once per request; the credential sent on the wire is the one
the error path redacts.

| field | meaning |
|---|---|
| `authHeader` / `valuePrefix` | the auth header the provider transmits and its wire-value prefix (`"Bearer "` on the OpenAI wire). |
| `firstKey` / `secondKey` | what the rotating resolver hands out on its first and second call; only `firstKey` may ever reach the wire. |
| `bystander` | the GUARD SHAPE 2 non-secret token planted in the echoed prose. |
| `echoMessage` | the upstream 401 message template (`{key}` / `{bystander}` placeholders) the mock echoes back. |
| `messagePolicy` | closed message-safety contract: `redacted-provider-prose` preserves reviewed upstream prose after exact-value redaction; `fixed-safe-message` discards that prose and emits an authored message. |
| `expectedMessage` | the exact safe message the error object must carry — asserted **byte-exactly**. |

Every policy still pins `expectedMessage` byte-for-byte and every harness checks
that neither resolver key leaks. For `redacted-provider-prose`, `[redacted]`
and the bystander must both survive: that proves exact-value removal rather
than an over-broad scrub. For `fixed-safe-message`, the bystander must not
survive: that proves provider-controlled prose was discarded. A second resolver
call is caught by the resolver-count and transmitted-key assertions. For the
redacted-provider-prose policy, the exact-message assertion independently
catches redacting the wrong key. Each language's harness asserts the resolver
call count directly.
Referenced from the top-level `index.json` as `credentialRedaction`.

## `access-token/token-v2.json`

The access-token v2 grammar (`docs/user-management/access-keys.md`): the
checksummed `aa_<type>_<keyId>_<secret><checksum>` format that inference and
management keys, and the session, invite and reset secrets, share. A **case
set**, emitted through the TypeScript grammar module
(`gateway-dashboard/src/access-token-grammar.ts`) and the real
`hmac1` verifier. No Python or Rust port consumes it yet: user management is
TypeScript-only.

| field | meaning |
|---|---|
| `root` | the verifier root every `verifier` is computed under (the gateway suite's pinned test root), threaded explicitly. |
| `length`, `types`, `bearerTypes`, `base62Alphabet` | the grammar's constants. `bearerTypes` are the only types a bearer header may carry. |
| `scannerPattern`, `testAllowlistPattern` | the secret-scanner rule and its test-token allowlist, as `.gitleaks.toml` carries them. |
| `checksumCheck` | the CRC-32 check value (`123456789` → `0xCBF43926`) and its base62 checksum. |
| `valid[]` | one token per type, assembled from fixed parts: `keyId`, `secret`, the `crc32` and `checksum` of `aa_<type>_<keyId>_<secret>`, the `token`, its `preview` and its `verifier`. |
| `cases[]` | `{name, token, accept, expected, wellFormed, family}`. |

Each port asserts, for every case:

```
parse(case.token, case.accept) == case.expected      (null for every malformation; never throws)
isWellFormed(case.token)       == case.wellFormed    (parse under every registered type)
classify(case.token)           == case.family        (prefix only: a type, "vk" or "other")
```

and for every `valid` entry, the checksum, CRC, preview and
`verifier == "hmac1:v1:" + hex(HMAC-SHA-256(root, token))`.

Deterministic because nothing is minted: the tokens use fixed time-0 keyIds
(ten leading zeros, the form `testAllowlistPattern` exempts) and rotations of
the base62 alphabet. The malformed tokens recompute their checksum where they
can, so each fails for the defect its name gives. The cases that pin a decision
(`*-secret-as-bearer`, the two cross-plane cases, `bad-checksum`,
`lowercase-key-id`, `81-characters`, `83-characters`, both wrong-separator
cases, `non-base62-secret`, `unregistered-type`) are the TypeScript consumer's
required names.

## `ts-compiled/control-events/user-management.json`

User Management's part of the TypeScript control-event contract, beside
`ts-compiled/control-events/events.json` and checked against the same schema
(`schemas/ts-compiled/control-events/control-event.schema.json`, whose enums
carry this vocabulary). A **case set**. It is a file of its own so that
`events.json` keeps only the core vocabulary lists and cases.

| field | meaning |
|---|---|
| `vocabulary` | what User Management adds: `actorKinds`, `authMethods`, `auditEventTypes`, the closed `authSucceededMethods` and `sessionRevokedReasons`, and its `resourceTypes`, `actions` and `changedFields`. |
| `idPatterns` | the actor and credential id shapes the validator checks: a management key's bare key id, a user's `usr_` id, a session's `ses_` id, a `credentialId`, and the master-key and operator fingerprint. |
| `valid[]`, `invalid[]` | `{name, event}` and `{name, reason, event}`, as in `events.json`. |

The valid cases cover a management-key actor, a user by session (with its
`credentialId`) and by personal token, the master key signed in by session, an
identity provider's SCIM push (recorded by its provider id), a key action and a
workspace action, the two security events
and an anonymous coalesced denial. Each invalid case breaks one actor or
security-event rule.

## `observability/console-otlp.json`

The console OTLP environment golden. TypeScript is the source of truth for the
gateway's console-observability environment variables; this vector pins the
small cross-language config seam that Rust and Python use before wiring a drain.

Rules locked by the vector:

- `TOKEDEX_CONSOLE_OTLP_ENDPOINT` wins over `TOKEDEX_CONSOLE_URL` when it is
  present.
- An explicit empty `TOKEDEX_CONSOLE_OTLP_ENDPOINT` disables the console drain
  instead of falling back to `TOKEDEX_CONSOLE_URL`.
- Console URLs normalize to a trace endpoint, with legacy `/api/otel` console
  paths mapped back to `/v1/traces`.
- `TOKEDEX_CONSOLE_OTLP_INGEST_TOKEN` is trimmed and, when non-empty, emitted
  as the `x-tokedex-console-otlp-ingest-token` header.

Each case has `{ name, env, expected }`. `expected: null` means no console OTLP
config should be produced; otherwise `expected` is `{ name, url, headers }`.

## `observability/otlp-behavior.json`

The OTLP behavior golden. This is a component-level behavioral conformance test:
each port drives its real observability recorder with the listed
`requestStart` and `response` sink events, captures the exported OTLP JSON, and
asserts the expected resource/span contract.

The vector intentionally pins only cross-language stable behavior:

- one successful response emits one OTLP span;
- span name and status match `expected.spanName` / `expected.statusCode`;
- every key in `expected.attributes` and `expected.resourceAttributes` is present
  with the exact OTLP `AnyValue` shape;
- every key in `expected.absentAttributes` is absent;
- no string in `forbiddenPayloadSubstrings` appears anywhere in the payload.

Do not assert clock-derived timestamps, span ids, or SDK language/name fields
from this vector. Implementations may differ there without breaking the shared
gateway behavior. Text-capture fields (`gen_ai.input.messages` /
`gen_ai.output.messages`) are explicitly absent for this metadata-only path.

An optional usage count the provider did not report is left off the span, never
exported as `0`. A response's `usage` always has input, output and total tokens,
and they are always exported. The other five counts are optional, and each one
that is missing takes its attributes with it:

| `usage` count | Attributes left out when it is missing |
|---|---|
| `cachedInputTokens` | `gen_ai.usage.cache_read.input_tokens`, `tokedex.usage.cached_input_tokens` |
| `cacheCreationInputTokens` | `gen_ai.usage.cache_creation.input_tokens`, `tokedex.usage.cache_creation_input_tokens` |
| `reasoningOutputTokens` | `gen_ai.usage.reasoning.output_tokens` |
| `imageInputTokens` | `tokedex.usage.image_input_tokens` |
| `audioInputTokens` | `tokedex.usage.audio_input_tokens` |

A reported `0` is still exported, so a consumer can tell "the provider reported
no cache use" from "the provider did not say".
`tokedex.usage.non_cached_input_tokens` is exported whenever `usage` is, and
counts a missing cache count as none. The case
`direct-success-unreported-counts-left-out` pins both halves: its response
reports a cache read of `0` and none of the other four counts.

A response with no `usage` at all is not pinned. TypeScript's response event
can leave `usage` out, and its span then carries no usage attribute. Python's
and Rust's response events always carry `usage`: when the provider reports
none, they fill in zero input, output and total tokens and export those zeros.

This vector does not pin ingest either. The TypeScript gateway's OTLP ingest
keeps the difference for the cache-read, cache-write and reasoning counts,
storing a missing one as `null`, and stores no image or audio count.

## `observability/default-enablement.json`

The **global observability switch** golden. Observability is ON by
default: a fresh gateway with no env and no `server.observability` key records
inference telemetry. The vector pins that default plus the house feature-toggle
precedence — built-in default **<** config file **<** `AA_ROUTER_*` env.

Top-level fields:

| Field | Meaning |
|---|---|
| `envVar` | the canonical env var (`AA_ROUTER_OBSERVABILITY`). |
| `envVarAlias` | the retained store-only spelling (`AA_ROUTER_OBSERVABILITY_STORE`). Permanent — no deprecation, no removal. |
| `configKey` | the config-file key (`server.observability.enabled`). |
| `truthy` / `falsy` | the accepted boolean tokens, compared after `trim().toLowerCase()`. |

Each `cases[]` entry is `{ name, env, configEnabled, expected }`:

| Field | Meaning |
|---|---|
| `env` | the process env for this case (only the keys shown are set). |
| `configEnabled` | `true` / `false`, or **`null` meaning the config key is ABSENT** (TS `undefined` / Rust `None` / Python `None`) — *not* the boolean `false`. |
| `expected.enabled` | the resolved global switch. |
| `expected.source` | which layer decided: `env`, `config`, or `default`. |
| `expected.warns` | optional (absent ⇒ `false`): exactly one startup warning is emitted. |

Each port asserts `resolve_observability_enabled(case.env, case.config_enabled)`
deep-equals `case.expected`. Rules locked:

- An env var counts as **present** only when defined AND not whitespace-only; an
  empty/blank value falls through to the next layer.
- A present env value **decides**, using truthy-or-nothing semantics: an
  unrecognized non-empty value (e.g. `"treu"`) resolves to `enabled: false`.
- `AA_ROUTER_OBSERVABILITY` wins outright over the alias; the alias is not
  consulted when the canonical var is present.
- An absent config key resolves to `{ enabled: true, source: 'default' }`. The
  `source` matters at startup: a store that fails to open **fails open** (warn +
  continue) on `default`, and **fails loud** (rethrow) on `env` / `config`.

`expected.warns` asserts the warning **count**, never its text — messages are not
cross-language stable. Referenced from the top-level `index.json` as
`observabilityDefaultEnablement`.

## `observability/request-opt-out.json`

The **per-request opt-out** golden. Given the resolved global switch,
the gateway-level default, and the request headers, this pins what the gateway
records. `header` / `headerAlias` / `textHeader` name the three headers
(`x-aa-trace`, `x-aa-trace-enabled`, `x-aa-trace-text`); `truthy` / `falsy` pin
the tokens, compared after `trim().toLowerCase()`.

Each `cases[]` entry is
`{ name, globalEnabled, traceByDefault, headers, serverTextCapture?, expected }`
(`serverTextCapture` optional, absent ⇒ `false` — it is the server-side
`AA_ROUTER_OBSERVABILITY_TEXT_CAPTURE` switch):

| `expected` field | Meaning |
|---|---|
| `traceEnabled` | the resolved per-request observation decision. |
| `recordSpan` | a metadata span is exported for the request. |
| `recordTimeline` | lifecycle trace events / the emitted-tool-call metric are recorded. |
| `captureText` | prompt/response/tool/error **text** is persisted. |

Rules locked:

- `x-aa-trace` is **tri-state**: truthy → on, falsy → off, absent **or
  unrecognized in both headers** → defer to `traceByDefault`.
- The canonical header wins over `x-aa-trace-enabled`; the alias is only read when
  the canonical header yields no override.
- An explicit opt-out records **nothing** — no timeline *and no span*
  (`recordSpan: false`). "Opt out" means the call is not in the store.
- Global OFF is a **hard floor**: a truthy `x-aa-trace` cannot re-enable
  recording, and the header is silently ignored (no 4xx, no warning header).
- The per-app default is **not** a hard floor, and that is the difference between
  the two switches. `traceByDefault: false` with no header records nothing (an
  absent override resolves the default, and an explicit `false` suppresses the
  span as well as the timeline — there is no per-app "metadata-only" mode), but a
  truthy `x-aa-trace` **does** opt such a request back in. The
  `per-app-default-off-*` pair and `global-off-truthy-header-cannot-force-on`
  differ only in `globalEnabled`, so they must be kept together — either alone
  fails to pin the distinction.
- Text capture is **independent** and needs BOTH switches plus a recorded span;
  turning observation on by default never widens content storage.

Referenced from the top-level `index.json` as `observabilityRequestOptOut`.

## `user-management/observability-read-dtos.json`

The observability read API as a store-mode TypeScript gateway serves it, with
User Management running: usage attributed to the authenticated key, grouped
and filtered by key, person and workspace, UTC series, the call list,
span-level scoping, money modes and server-side CSV. A
**case set**, and TypeScript-first: no other port has User Management, so no
port consumes it yet. It sits outside
`observability/`, whose files the Python suite requires `index.json` to list,
and leaves `observability/read-dtos.json` and its consumers unchanged.

Every response is what the gateway's own read router answered over the
in-memory reference store, never a hand-written copy.

| field | meaning |
|---|---|
| `calls` | the stored calls every case reads. |
| `cases[]` | `{name, dto, request, response}`. `request` is `{path, reach, money}`: the reader's reach as the access gate decided it (`{kind: 'all'}`, or `{kind: 'some', filters}`) and the money view the reader's roles gave (`raw` or `hidden`). `dto` names the response type in `gateway-dashboard/src/observability-dto.ts`. |
| `csv[]` | `{name, json, request, contentType, contentDisposition, body}`: a server-side export, which a consumer rebuilds byte for byte from the JSON case `json` names. |
| `csvColumns` | the export column lists, the download contract (columns are appended, never reordered). |
| `reservedGroups` | the reserved group names and their labels. |
| `moneyModes` | `raw`, `hidden`. |
| `invalid[]` | `{name, reason, value}`: shapes a served response never takes. |

Rules a consumer checks on every case: each response names its `money`, and
under `hidden` carries no `costUsd` at all (absent, not 0); a directory never
names a reserved group. The TypeScript consumer is
`typescript/packages/gateway-dashboard/src/observability-attribution-vectors.test.ts`.

## `run/*.json`

The buffered multi-step orchestration suite. Cases are authored as language-neutral
scripted provider responses and tool outcomes in
`packages/_test-suite/src/run-conformance.ts`, then evaluated through the real
TypeScript core `run()` implementation. The exporter records the result rather
than hand-computing an expected transcript.

Referenced from the top-level `index.json` as `run`. `run/index.json` is
`{ suite: "run", files: ["behavior.json"] }`.

Each `behavior.json` case contains:

- `input`: initial messages, data-only tool definitions/outcomes, and optional
  `maxSteps`;
- `responses`: canonical responses returned by the scripted provider;
- `expected.ok: true`: the complete `RunResult`, model-call count, and tool
  execution order; or
- `expected.ok: false`: a classified configuration/tool-execution error plus
  the call count and execution order at failure.

The suite pins one-step completion, tool continuation, sequential execution of
multiple emitted tool calls, replayable messages, aggregate usage,
`max_steps`, and the four tool error subkinds. A port must drive its real run
implementation with the scripted data and reproduce the expected projection.
TypeScript, Rust, and Python all consume this suite. Rust validates the one
fractional `maxSteps` fixture at its raw JSON adapter because the public
`Option<u32>` API makes that invalid value unrepresentable.

## `json-schema/strict-patch.json` — patcher rules

The strict-patch rules (port of `core/src/internal/json-schema.ts`):

- **Strict-incompatible** (return unchanged, `strictCompatible: false`) when any
  node has: a `$ref` sibling (other keys alongside `$ref`); a recursive `$ref`
  (`#` or `#/…`); `allOf`; `additionalProperties` set to anything other than
  `false`; or an object whose `required` does not list every property (no silent
  optional→required promotion).
- **Patch** (when compatible): strip top-level `$schema`; on every object node
  add `additionalProperties: false` if absent and set `required` to the union of
  existing `required` + all property names; recurse through `properties`, array
  `items`, `anyOf`/`oneOf`/`allOf`, and `definitions`. `default` annotations are
  preserved.
