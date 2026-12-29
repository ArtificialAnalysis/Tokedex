# Endpoint integration

This manually invoked Vitest suite exercises an API endpoint through raw HTTP
and Stirrup on gateway targets. It is the workspace package
`@tokedex/_endpoint-integration` under `typescript/integration/endpoint`,
separate from the ordinary package tests:

- its offline unit tests under `unit/` are the Vitest project
  `@tokedex/_endpoint-integration` of the root `typescript/vitest.config.ts`
  (`pnpm test` here, or `pnpm exec vitest run --project
@tokedex/_endpoint-integration` from `typescript/`);
- the mocked replays are Vitest projects too: `vitest.replay.config.ts` here
  replays the self-host gateway (`pnpm integration:endpoint:mocked`; see
  [Mocked runs](#mocked-runs-recordreplay));
- `pnpm integration:endpoint` (`vitest.live.config.ts`), run from this
  directory, exercises a configured live boundary.

Every `pnpm` command below runs from this directory unless stated otherwise.

Use a Node version supported by this package's `engines` range (CI pins
**22.23.4**). Run its `.ts` entry points directly with `node`: Node strips
erasable types, without `tsx` or an emitted harness build. Relative harness
imports use `.ts` extensions.

`pnpm typecheck` strictly checks every harness module and unit fixture with
`noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, and
`verbatimModuleSyntax`. Enums, runtime namespaces, parameter properties, and
value imports used only as types are rejected before execution. Node's type
stripping does not perform type checking, so both checks are required.

Harness modules and unit fixtures use TypeScript contracts. Positive and
`@ts-expect-error` negative fixtures protect the production-consumed event and
proxy contracts.

For a fresh gateway checkout, install/build the TypeScript workspace, then run
this directory's `pnpm typecheck`. The workspace supplies the package
declarations and runtime dependencies; the harness runs directly from source.

`pnpm test` runs `unit/**/*.test.ts` under Vitest on the workspace's shared
preset (`typescript/vitest.shared.ts`): one process per file and the
shipped-catalogue read trap when `AA_ROUTER_SHIPPED_READS_LOG` is set. The
live entry `endpoint.integration.test.ts` has a config of its own,
`vitest.live.config.ts`, whose exact include keeps unit files such as
`unit/*.integration.test.ts` out of a live run.

Any later parent restack requires reviewing its delta and rerunning affected
checks against the new source and artifacts.

The runtime contract can target a Tokedex gateway, OpenAI Responses, an
OpenAI-compatible Chat Completions endpoint, or Anthropic Messages.

## Run

After the normal repository install, configure a target with the variables
below and run the suite directly:

```sh
pnpm integration:endpoint
```

A curl cell captures route headers. The Stirrup driver reports reduced evidence.

The suite never accepts an API-key value in its own configuration. For a
custom credential source, set `AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR` to the
name of the environment variable that already contains the key. This override
takes precedence over the conventional credential variable for a known
endpoint. The key is not written to artifacts or forwarded to setup tools.

| Variable                                 | Meaning                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| `AA_ROUTER_INTEGRATION_BASE_URL`         | Target API base                                                          |
| `AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR`  | Name of the environment variable containing the target credential        |
| `AA_ROUTER_INTEGRATION_PROTOCOL`         | `router`, `responses`, `chat-completions`, or `messages`; default router |
| `AA_ROUTER_INTEGRATION_MODEL`            | Required only for a provider-native protocol                             |
| `AA_ROUTER_INTEGRATION_REASONING_EFFORT` | Optional reasoning level forwarded through supported clients/protocols   |

Known hosted endpoints use their conventional credential variables when a
generic override is absent:
`OPENAI_API_KEY` for OpenAI, and `ANTHROPIC_API_KEY` for Anthropic. This
fallback is matched against the exact reviewed target or official hostname so
a provider credential cannot be forwarded to an arbitrary custom endpoint.

Provider-native mode requires curl. For gateway targets, install uv and Python 3.12. The suite syncs Stirrup from its locked project under `python/`.

Use Vitest's native name filter for focused investigations:

```sh
pnpm integration:endpoint -t '::(gpt-6-luna|gemini-3\.8-flash|claude-haiku-5-5)::'
pnpm integration:endpoint -t 'non-agent-one-shot.*curl.*gpt-6-luna'
pnpm integration:endpoint -t 'claude-haiku-5-5.*best_effort' --retry=1
```

The suite runs one Vitest worker with a bounded concurrent cell pool. Native
clients retain bounded turns and timeouts.

Each cell's client reaches the target through a loopback proxy that counts
its requests. A client that goes over its scenario's request budget
(`config/request-budgets.ts`: 40 for native compaction, 20 for a tool turn,
and a few for each non-agent scenario) is refused and stopped at once, and the
cell fails with `request budget exhausted` instead of running to its process
timeout. The budgets sit well above what a green cell sends, so only a client
that keeps re-sending reaches one.

`AA_ROUTER_INTEGRATION_BASE_URL` and `AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR`
configure a hosted gateway and localhost alike. Router release identity is
discovered from `/readyz`; it is not an input. Plain HTTP is accepted only on loopback, and target URLs may not contain
credentials, a query, or a fragment.

### Run against compiled Worker and Node gateways

`worker` (the default) and `gateway` both use the installed compiled authority.
The gateway runs the built Node gateway in-process on `@hono/node-server`; it
refuses stale builds and records the build content hash in the run manifest.
`worker-compiled` and `gateway-compiled` remain local aliases with their
existing evidence identities. The bare legacy engine loopback has been removed.

For a separately authorized live run, serve the gateway with provider keys in
its process, then point the suite at it using the variables it prints:

```sh
pnpm integration:target:serve --kind gateway --live
```

`AA_ROUTER_INTEGRATION_TARGET_KIND` selects the gateway variant expectations in
`targets/capabilities.ts`: authentication envelopes, discovery documents and
compiled public identity. Every gateway variant binds matrix slugs to compiled Groups or
ModelGroups and uses their native provider wires. Worker discovery contains
compiled rows only. The gateway checks `/v1/models`; the Worker additionally
checks its compiled capability document.

`compiled-authority` is the only supported slug source. Every target refuses a
configured `legacy-catalogue` source. Preflight supports only the managed
Worker and compiled Node discovery shapes; historical `self-host` discovery
is refused before an HTTP probe. Provider scheduling derives its candidate
scopes from the compiled bindings across client dialects, and public Worker
capability rows reject fields outside the installed metadata contract.

Historical runs stamped `legacy-catalogue`, or
without a slug source, require their original source revision to interpret.
Existing exceptions keep their reviewed target scope and approval provenance;
retiring a gateway variant never transfers an approval to another gateway variant.

On both compiled targets, compaction cells are sized from the Codex
discovery row of the model actually sent, which must advertise exactly the
window compiled authority seals (with a compaction limit of
⌊window × 55 / 100⌋), and no window where none is sealed.

A compiled target binds each matrix slug through compiled authority
(`targets/slug-bindings.ts`): a slug is sent only when compiled authority
seals it as a public model id, through a Group or a ModelGroup. A
ModelGroup's cells reach every candidate's deployments, each on its own
Group's native wire, and advertise the ModelGroup's sealed window, its
reviewed ceiling included. The Worker serves every sealed `aa/*` id through
the compiled lane in every environment.

A slug compiled authority does not seal is an expected target limitation.
Cell ids keep the `aa/*` slug on every target, so runs pair across
targets; each attempt row adds the `request_model` actually sent and its
`slug_binding`. The fast-members, live-record, live-members and live-member-responses scopes alone bind a slug to one
member's own Groups (a `stand-in` binding), so each recording names one
model; such a cell exercises that model, never `aa/*` addressing, and is
never gate evidence. `pnpm integration:results` refuses such a run unless
passed `--allow-stand-ins`, and then labels every stand-in slug.

Pins, limitations and expected-refusal rules apply only to their reviewed
compiled target coordinates. Historical legacy approvals do not apply to the
current gateway variants. A compiled entry needs compiled evidence. A gateway refuses a strict request with
a 422 that names the refused JSON paths but not the degradation codes, so a
compiled rule sets `status: 422` and is keyed on `paths` alone.

The compiled preflight also records whether the gateway applies the caller's
`x-tokedex-fidelity-policy`. It sends a value that is not a policy, with an
invalid body: a gateway that applies the header refuses the value before it
reads the body, and neither kind of gateway reaches a provider. Every compiled
row carries the finding as `fidelity_header`. A compiled expected-refusal
rule matches only rows from a gateway that applies the header, and a mocked
compiled run on a gateway that ignores it is stamped red, never green, since
every cell ran at its group's default policy whatever it asked for.

```sh
pnpm integration:target:serve --kind gateway-compiled --live
```

### Run against a provider-native endpoint

Provider-native targets additionally set a wire protocol and model. Base URLs
may include the conventional trailing `/v1`; endpoint paths are joined without
duplicating it.

OpenAI Responses:

```sh
export AA_ROUTER_INTEGRATION_BASE_URL=https://api.openai.com/v1
export AA_ROUTER_INTEGRATION_PROTOCOL=responses
export AA_ROUTER_INTEGRATION_MODEL='<openai-model>'
pnpm integration:endpoint
```

Custom OpenAI-compatible Chat Completions endpoint:

```sh
export AA_ROUTER_INTEGRATION_BASE_URL=https://provider.example/v1
export AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR=CUSTOM_PROVIDER_API_KEY
export AA_ROUTER_INTEGRATION_PROTOCOL=chat-completions
export AA_ROUTER_INTEGRATION_MODEL='<provider/model>'
pnpm integration:endpoint
```

Anthropic Messages:

```sh
export AA_ROUTER_INTEGRATION_BASE_URL=https://api.anthropic.com
export AA_ROUTER_INTEGRATION_PROTOCOL=messages
export AA_ROUTER_INTEGRATION_MODEL='<anthropic-model>'
pnpm integration:endpoint
```

Set `AA_ROUTER_INTEGRATION_REASONING_EFFORT` to `none`, `minimal`, `low`,
`medium`, `high`, `xhigh`, or `max` when the selected endpoint and client
support an explicit reasoning level.

Provider-native mode runs the raw HTTP scenarios for the selected protocol and
model once, using the matrix's strict row as the protocol-neutral coordinate.
Gateway discovery, routing headers, fidelity-policy assertions, duplicate
best-effort rows, and native router-client scenarios are explicitly skipped
because those are AA Router contracts, not provider API contracts.

## Layout

Everything the suite needs lives in this directory. `scripts/` holds only
executables, and the offline unit tests run under `pnpm test`.

| Directory    | Holds                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `config/`    | Path, timeout, request-budget, marker and compaction constants. Leaf modules with no project imports.                          |
| `matrix/`    | The matrix: dimensions, cell construction, static limitations, and the expected-rejection rules.                               |
| `scenarios/` | Protocol-shaped request bodies, prompts, and pure readers over native client event streams.                                    |
| `clients/`   | HTTP and Stirrup drivers and synthetic HTTP conformance fixtures.                                                              |
| `run/`       | Target derivation, credentials, preflight, the managed Python environment, and the run orchestrator.                           |
| `report/`    | Failure classification, the evidence store, run artifacts, and the `RESULTS.md` generator.                                     |
| `mock/`      | The record/replay pilot: the loopback provider double, checked-in fixtures, and the mockgen/mocked/compare/watch entry points. |
| `targets/`   | Compiled Worker and in-process gateway drivers, their capability descriptors, slug bindings, and `serve`.                      |
| `unit/`      | Offline native-Node `*.test.ts` fixtures; Vitest collects only the matrix entry point.                                         |

`errors.ts` is a leaf holding `MatrixError` and `EndpointIntegrationError`.
Imports run strictly downward from `config/` and `errors.ts` up to the Vitest
suite, so the graph stays acyclic.

## Results tables

`pnpm integration:results` generates the compatibility tables (`RESULTS.md`)
from a run's artifacts:

```sh
pnpm integration:results
```

It reads the newest run directory by default; pass a path to pick another.

## Mocked runs (record/replay)

The full selected matrix records and replays through a loopback provider
double. The local Worker runs in a dedicated `proxy` provider mode that
forwards every provider wire (OpenAI Responses, Anthropic Messages, Google
generateContent, streaming included) to a loopback Node process; the Worker
itself never holds a provider key in local mode. The gateway uses placeholder
credentials and its compiled provider fetch seam to reach the same loopback
process. Both gateway variants replay one fixture set, retaining each request's native
upstream host and path behind an `/_upstream/<host>` path tag and, for fault
runs, an `/_deployment/<id>` tag. The double strips these tags before matching
the wire. Every mock command accepts `--target worker` or `--target gateway`;
the native wire follows the selected compiled Group.

Replay serves a fixture by provider, wire and scenario, and a model without
its own recording gets another model's. On a compiled target every cell a
replay would serve that way is known before the run, and its row records
the fallback and lands on the failing `replay_fallback` outcome, never
green; `replay-fallbacks.json` in the run directory attributes each one.
That prediction counts every member of a ModelGroup, including one that
refuses the cell's requests outright. So the mocked run turns on the
compiled target's admissions diagnostic, which logs each ModelGroup
request's member admissions to a run file. Each record is keyed by a
digest of what admission read: the method, path, `x-tokedex-fidelity-policy`
value and body bytes. The suite joins the records to the requests the
cell's budget proxy forwarded, which it digests the same way. The row's
`model_group_admission_join` records the outcome. Once every request that
could reach admission has its records, a member no record admits is listed
in `unadmitted_members`, and the fallbacks only it could reach leave the
row. A record may leave a member out: a continuation turn pinned to one
member evaluates only that member. A served request with no record after a
two-second wait stops the join with an `error` naming it, and the row keeps
its whole prediction; the gate lists every such cell. A gateway
relays a provider's 4xx with no serving-deployment header, so the replay
double logs every exchange it sees (when, and for which model), and the
budget proxy notes when each request was sent and answered. A 4xx counts
as served when an exchange for one of the cell's candidate models arrived
while it was in flight, or when the log is unreadable. While the join is
on, a ModelGroup cell holds its candidates' upstream models exclusively and
every other cell holds the models its route reaches, shared, so no other
cell's exchange can fall inside a joined cell's window. Any other request
answered 4xx still without a record after the same wait was refused before
admission. It reached no member and leaves the
join; the row's `refused_before_admission` counts them. A cell with no recorded request
left has no evidence (`no_evidence`) and drops no member. A token count never reaches admission and is
left out.
An unpredicted served fallback fails the run. Compiled replay is stamped even
when red, with a `verdict` in `mock-run.json`, so cross-target comparison retains
what is missing instead of treating an absent stamp as successful evidence.

A fixture is keyed by scenario, wire and model, not by the request that
recorded it, so serving follows the provider wherever its answer depends on
the request. An OpenAI Responses reasoning item's `encrypted_content` does
not: OpenAI documents it as returned only when the request's `include` names
`reasoning.encrypted_content`, but on 2026-09-26 three live
`gpt-5-mini-2025-08-07` calls with no `include` (`store: false` twice,
`store: true` once) each returned it, and so did every live `gpt-5-mini`
(95 of 95) and `gpt-5.6-luna` (33 of 33) reasoning response without the flag
in that day's live legacy run. The double serves it as recorded, buffered
and streamed alike. A recording whose reasoning carries none cannot answer
as the provider would, so it is a replay mismatch: it is served, written to
`replay-mismatches.json` in the run directory, and fails the gate's
`replay-faithful` rule. Record runs keep each Responses request's `include`
in its fixture entry as `request_include`, for information only: the
provider's answer does not depend on it. Fixtures recorded earlier lack it.

A gate replay (`AA_ROUTER_REPLAY_GATE=1`) makes a compiled replay removal
evidence: a slug without a compiled group fails instead of being a target
limitation.

The lifecycle is: record real traffic, review and commit the regenerated
fixtures, then iterate offline against them, comparing dispositions with the
record run.

Record real provider traffic and regenerate the checked-in mocks (requires
real provider keys in this shell only; they stay in the recorder process,
are swapped in per provider on the outbound leg, and are never written to
recordings, fixtures, or artifacts - every scan fails closed):

```sh
export OPENAI_API_KEY=...       # from your developer environment
export ANTHROPIC_API_KEY=...
export GOOGLE_AI_API_KEY=...
pnpm integration:mockgen
```

A recorded host with a tenant slot (an account id in the path, a resource
name in the host) also needs its slot settings exported, under the names its
deployment's `slotResolverRefs` give. They stay in the recorder like its key:
the gateway and the Vitest child resolve synthetic values, the recorder puts
the real ones on the outbound request only, and every row records the
template and has the real values redacted. The run fails if a copy of a real
value remains in the recordings, the run directory or the generated fixtures
(`mock/slot-leftovers.ts`).

Every record run also needs a spend guard (`mock/spend-guard.ts`):
`AA_ROUTER_SPEND_LEDGER` names the run's ledger file and
`AA_ROUTER_SPEND_STOP_USD` its stop in dollars, and `integration:mockgen`
refuses to start without them.

- Each provider call holds its worst case at the sealed list prices before
  it is forwarded, and the hold is written to the ledger at once. The worst
  case is a token per request byte at the highest input rate, plus the
  request's output cap (twice over for Gemini, for thoughts).
- A request with no cap is forwarded with a 16,000-token cap in the field the
  gateway itself uses, so the provider enforces what the hold assumes; the
  recording keeps the gateway's body.
- Reported usage replaces the hold. A call with no usage, and a hold an
  earlier command never settled, are charged the whole hold.
- A call that fits only once the calls in flight settle waits for them. A
  call whose hold alone would take settled spend past the stop is refused
  with a 503 naming the guard, and so is every call after it.
- Commands of one run share the ledger, so the stop covers them all.

`integration:mockgen` takes `--scope <name>` (default `all`), and a mocked
replay takes the same names in `AA_ROUTER_REPLAY_SCOPE`: `pilot` (the two original curl cells),
the replay partitions `non-agent`, `agent-tool` and `compaction`. Stirrup drives the last two. See `mock/scope.ts` for additional capture and replay scopes. The comparator reports pinned limitations separately.

A replay of the `fault` scope runs the `fallback-under-fault`
cells (`matrix/fault-cells.ts`) instead of the matrix. They are not matrix
cells and do not change its hash, and the scope never records. The cells
are derived from compiled authority: every listed Deployment Group whose
members sit on two or more providers gets them, one set per public model and
protocol, so failing one member always leaves a real sibling on another
host. The availability cells
send one request whose prompt carries a fault marker, and the double's
fault plan (`mock/faults.ts`) answers the first group member the request
reaches with a 429, a 503 or a reset connection. The cell passes only when:

- another member serves the answer, and the route header names it;
- the failing member used exactly the authority's `maxNativeAttempts` budget;
- the request stayed within the group's attempt ceiling.

The gateway and Worker targets, including their compiled aliases, tag
each provider request with its deployment, so the double tells members
apart. (A compiled fault run gives each deployment its own placeholder
credential, which the fetch seam turns into the tag; the Worker does this in
its local proxy mode under `AA_ROUTER_LOCAL_TAG_DEPLOYMENTS`.) Historical legacy
Worker evidence uses attempt order. A group whose members serve different models passes only if
the served model differs from the failed one and the route header names the
member serving it. A fallback between members serving one model cannot be
told from a retry, so it is labelled `member-unproven` and lands on the
non-green `failover_unproven` outcome: it never counts as proof of failover. A `mid-stream-reset`
cell breaks a streamed answer after its first answer text, and a `refusal`
cell answers with a provider content refusal (OpenAI's content-policy 400,
Google's blocked prompt; OpenAI-compatible hosts share OpenAI's); both pass
only if nothing falls back. Anthropic's client classifies no content refusal,
so a refusal cell of a Group with an Anthropic member is a static limitation.
The double can also stall a request without answering, but no cell uses
that.

Fixtures live under `mock/fixtures/<provider>/<wire>/<key>.json`, keyed by
recorded provider model. They are regenerated only when the run's cells
finish inside their expected-disposition families; a failed record run
keeps its recordings and leaves the committed fixtures untouched. The
generator merges per recorded model with the first recording winning, so
repeated runs accumulate every deployment variant routing selected, a
fallback's included, without churning committed content (provider phrasing varies between runs;
delete a fixture file and re-record to refresh it deliberately). A recorded
variant is kept only if it passes what the clients assert on its turn, or
every cell replaying it would fail: a summarize turn carries text and calls
no tool, a wrap-up
answer passes the agent clients' final-answer check (see Assertions and
artifacts) and makes no further tool call, a finish turn calls `finish` with
the tool marker in its reason, and a tool turn makes exactly one call.
Generation and red-run folding prune the full fixture store against the compiled
catalogue, even when recording is scoped. Only exact provider/wire/upstream-model
keys survive; `+thinking` variants are admitted only on the Messages wire.
Pruning deletes scenario files whose responses become empty, including existing
empty shells. Catalogue retirements must prune fixtures in the same PR.
The unit test `unit/replay-fixtures.test.ts` diagnoses orphan keys and empty
files without writing, and holds `mock/reasoning-tool-required.json` and
`mock/recording-cover-required.json` to the catalogue as file snapshots (from
`typescript/`, `pnpm exec vitest run --project @tokedex/_endpoint-integration
replay-fixtures -u` rewrites them for review). From this directory,
`node --import tsx mock/generate-fixtures.ts --prune` removes orphans; it accepts
`--fixtures <dir>` for a custom store. Coverage is checked
before generation prunes or writes, so orphan-only and empty fixtures cannot
stand in for missing recordings.

A record run writes fixtures only when it ends green. On the full matrix
(`--scope all`) up to three red cells count as live-model variance and are
listed; a narrower record scope tolerates none, since a red cell there is a
large share of what the run records. The comparator holds RECORD_FLAKE
cells to the same budget.

Review and commit the fixture diff under `mock/fixtures/`. Raw recordings stay
under the gitignored `.local/mockgen/`.

A red record run can still be folded offline, from its green cells only.
Recordings carry no cell id, so each one is attributed by time: an attempt
row's `timestamp` is the cell's end, and its window is
`[end - elapsed_ms - 1 s, end + 1 s]`. A recording is kept only if it falls
in a green cell's window for its target (provider, wire and model), and in
no window of a red cell of that target that may have dispatched and whose scenario uses the recording's
fixture key (a one-shot cell cannot have sent a summary request). A red cell
counts as dispatched when its `provider_dispatched` is `true` or
`"unknown"`, or its `serving_deployment_answered` is `true` (an earlier
turn was served before a later one was refused). A cell's targets are the
provider wires and upstream models of the compiled route its run bound the
slug to.

```sh
node --import tsx mock/fold-red-run.ts --run .local/runs/<run id> \
  --recordings .local/mockgen/<ts>/recordings.jsonl --scope <record scope> \
  --ledger <spend ledger>
```

It writes the kept recordings to `<run dir>/folded-recordings.jsonl`, then
generates fixtures from them (`--fixtures <dir>` targets another tree). The
generator never keeps a response cut off at its output cap. With the live
run's spend ledger, it also counts the calls that went out with the guard's
own output cap and lists every call whose reported usage cost more than its
hold.

A full-matrix run that ends green with tolerated red cells still writes
fixtures from every recording, the red cells' included. Discard that fixture
diff and fold the run with `mock/fold-red-run.ts` instead.

Run cells offline against the committed fixtures (no keys, no network),
then compare per-cell dispositions with the record run:

```sh
AA_ROUTER_REPLAY_SCOPE=all pnpm integration:endpoint:mocked
pnpm integration:mock:compare --target gateway
```

A mocked replay is a Vitest file. `vitest.replay.config.ts` here replays the
self-host gateway. Each case runs its cell on its targets and judges each side as the
suite always has: the case's own assertion, the cell's expected-disposition
family, and after the cases the run's replay fallbacks, replay mismatches,
fidelity header and exchange count. A complete run is stamped for the
comparator; a run a test name filter (`-t`) narrowed is not.
`AA_ROUTER_REPLAY_ORDER=reversed` starts the cells in reverse order.

A replay file may run one shard of `non-agent`, `agent-tool`, `compaction` or
`continuation-loss` (`shard: "<index>/<total>"` in its selection; see
`matrix/shards.ts`). The shards of one total together run each cell of the
scope once, on targets of their own, so their files run side by side. A
shard's run is stamped for its own cells: the `scope` of its `mock-run.json`
names the scope and the `shard`, as its cross-target parity report does.

The comparator retains each cell's classification, outcome, route, pin and
refusal evidence. MATCH_GREEN and rule-matched green variants describe served
or explicitly expected outcomes; pins and limitations stay labelled rather
than becoming serving proof. DIFFER, MISSING and replay fallbacks fail unless
an existing reviewed rule covers the exact coordinate. It writes `parity.json`
beside the replay artifacts and prints the differences.

With no arguments it pairs the newest stamped record and mocked runs for one
gateway variant (`--target <kind>`, default `worker`), requiring matching scope and current
matrix identity. Pass two run ids explicitly with `--pair <a> <b>`, or use
`--intersect` to compare two deliberately different scopes or matrix contracts.

`--scope <name>` restricts automatic run selection to that scope, so an extra
direct-Group or lifecycle run cannot displace the full-matrix comparison.
`--cross-target <kind-a> <kind-b>` pairs the newest stamped mocked run of
each target instead. Identical results across targets means the same
(classification, outcome, green) per cell id; RECORD_FLAKE is not available
there because two replays share no live variance. Route evidence is compared
as well: a served deployment must belong to the cell's slug on both sides
(ROUTE_FOREIGN fails), and since every member routing policy is
deterministic (`routing.ordered.v1`, `model-group.cost.v1`, `model-group.quality.v1`),
both sides must pick the same deployments in the same order (ROUTE_DIFFER fails). The result is
written as `parity.<a>-vs-<b>.json` beside the right-hand run.

Current comparison uses compiled authority on both sides. An unbound slug or
another model's replay recording remains non-green. Stand-in cells are labelled
and cannot provide gate evidence. `--gate` requires both runs to cover the
complete `all` scope of one matrix, both to carry gate stamps, no stand-in or
unbound cells, and neither run to have failed its own gate. Refusal evidence
must retain the target's public status/code, fidelity-header handling and
provider-dispatch evidence; equal refusals do not prove provider success.

The per-cell parity and route classes live in `mock/cell-parity.ts`.

For iterative work, run a replay file under `vitest` (watch mode, without
`run`) at a narrow scope (`AA_ROUTER_REPLAY_SCOPE=pilot` with
`endpoint:replay-scope`, or a `-t` filter). Each rerun starts its targets and
replay server again and writes a normal artifact directory.

Mocked runs are local-target evidence only, disclosed via
`x-tokedex-local-provider: proxy`; they are never deployed-provider
evidence, and `pnpm integration:results` skips kind-stamped runs when
picking its default run.

## Assertions and artifacts

The suite registers a representative matrix of selected non-static cells and
explicit static skips, a subset of the complete catalogue matrix. Deleted
coordinates are no longer endpoint evidence and have not been moved to a
nightly job.

The xAI cases retain Responses transcript replay and Stirrup include and finish handling.
A direct model's Messages and Responses Groups over its Chat Group's own
members add no cells: they reach that same Chat route, which the aa/glm cells
already cover on every dialect.

Raw HTTP one-shot checks retain all nine public groups, all three protocols
and both fidelity policies; every group also retains both Responses continuation
policies. Repeated client and state flows cover native Responses, Messages and
Google routes, with additional compatible-provider prompt-cache/custom-tool,
ranked-route, and thinking-budget controls. All native client interfaces retain
strict and best-effort coordinates on both gateway variants; existing pins
remain explicitly unproven. Unsupported
client/protocol/scenario interfaces appear once rather than once per model and
policy. These cells do not establish every model/client permutation.

Preflight assertions cover health,
readiness, release identity, the compiled catalogue, model and Codex compaction
discovery, authentication envelopes, and SDK-user-agent edge admission.
Missing discovery metadata fails preflight and blocks only dependent compaction
cells.

Expected fidelity and public-contract rejections pass only when their complete
coordinates and stable error codes match `expected-errors.ts`. Edge, state,
projection, semantic, tool, provider, or client regressions remain failures.

Sanitized evidence is written beneath
`.local/runs/<generated-run-id>/`, including the
manifest, preflight responses, append-only attempts, invocation history, client
versions, discovered target identity, and final summary. The artifact path is
printed at the end of every run, including setup failures.

An attempt row's `elapsed_ms` is how long the cell ran; `queued_ms` is how long
it first waited for a scheduler slot, so a cell queued behind a slow one does
not read as slow itself. `client_requests` is how many requests its client
sent the target. The request-budget proxy also records what an agent client's
own output may not carry: `proxy_error_status` and `proxy_error_code`, the
last error response the target sent the cell and its public `error.code`, and
`serving_deployment_answered`, whether any answer named a serving deployment
(`x-tokedex-deployment`). A named deployment is evidence of dispatch; an
answer without one proves nothing either way. These stay apart from
`http_status` and `error_code`, which record what the client itself reported.

## Synthetic HTTP conformance

The post-SDK controller tests inject a process and a target into the compiled client fixture. They exercise HTTP delivery, cancellation, budgets and observations without starting a coding client. They provide no evidence of coding agent compatibility.

### Direct Groups

The mocked-only `direct-groups` scope's cells are outside the ordinary
representative matrix and its manifest hash. The Sol Responses and Sonnet, Opus and Fable Messages cases use HTTP under both fidelity policies. Fable includes one-shot and transcript replay.
Every upstream model/key must have an existing recording. This scope supplies
extra runtime coverage, not full-matrix
removal-gate evidence.

```sh
AA_ROUTER_REPLAY_SCOPE=direct-groups pnpm integration:endpoint:mocked
```

Each Sol, Sonnet and Opus model/policy also has a serial raw-HTTP delayed tool-result cell. It seeds
two fresh tool turns through the replay proxy using existing recorded responses,
echoes the returned native tool IDs and complete output, and advances the isolated
gateway clock by six minutes and by 24 hours plus one millisecond respectively.
The gateway uses its production retention default; no shorter test TTL is injected.
Both responses are expected to be served: the exact owner/namespace lease lookup
must find one lease at six minutes and none after retention. The engine's
`unleasedToolResultsAdmissible` contract admits complete client-owned tool history
on these single-credential native Groups after expiry, including client-held
state. Provider handles and public custody handles remain outside this permission.
Each HTTP turn must dispatch exactly once to the addressed model; artifacts retain
the two lookup observations and all four serving routes.

### Continuation loss

The mocked-only `continuation-loss` scope has 168 plaintext protocol/root/policy/lifecycle cells and 16 Messages thinking-state controls. The raw Haiku control is a real single-deployment Group; its explicit synthetic Worker grant exists only in this isolated fixture. The ordinary matrix, pins, approvals and full removal gate are unchanged.

```sh
AA_ROUTER_REPLAY_SCOPE=continuation-loss pnpm integration:endpoint:mocked
```

Each cell separately counts two canonical Engine tool-turn seeds and two authenticated HTTP requests. The first HTTP request must resolve exactly one lease under the issued owner and namespace and pin its original deployment. A second fresh seed precedes the loss transition. The HTTP follow-up must observe the owner- and namespace-scoped lookup, exact dispatch count, native answer or exact refusal. Seeds use synthetic provider replies and do not count as public HTTP turns or proxy exchanges.
Plain Google strict loss requires `unsupported` HTTP 422 naming exactly `$.input[1].providerState` and zero dispatch; owned custody-history mismatches retain their separate named public reason.
The Messages thinking-state controls are served after every loss on both gateway variants, because both `aa/anthropic` members use one credential.

Delayed cases advance an injected clock past the issued expiry. Gateway restart replaces the embedded lease store while retaining the principal and verifier. Worker restart stops and starts Workerd with its actual D1 persistence retained: this is a durable present-pin control. Configuration changes reseal the tenant configuration under a new revision; old leases remain in their old namespace. The gateway recompiles and admits that real authority and uses its runtime replacement. The Worker fixture reseals its installed compiled rows under the resealed tenant configuration's content digest, the revision input a compile records, and admits them. The Worker revision case composes production authentication, bounded parsing, compiled inference and production error framing through the existing authority seam; other Worker cases use the full entrypoint. Model switches address another actual Group with the same owner and call ID.

An explicit cross-target comparison of these 184 IDs is expected to report three structural differences at ordinary restart, one per protocol for Google strict. The embedded gateway loses its lease and refuses; D1 retains its lease and serves. These are different persistence conditions, not approved parity exceptions. Run the existing comparator and report its exit and paired mechanisms honestly; its `--gate` still requires the complete `all` scope.

Only Messages exposes the selected client-held thinking state to this predicate. Chat rejects signed state in its public grammar; the Responses gateway path refuses encrypted fields without its request-local secret bridge. Canonical Engine tests separately cover encrypted content and other provider state. Custody, provider handles and owned native fallback witnesses remain separate mandatory refusal coverage, and Engine tests cover partial lease hits. This scope does not qualify live provider signatures or durable embedded storage.

### Fable recording preparation

The Fable recording scope covers strict Messages one-shot and transcript replay with a three-request budget. It requires the Anthropic key and separate recording authorization.
