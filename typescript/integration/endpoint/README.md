# Endpoint integration

This manually invoked Vitest suite exercises an API endpoint through raw HTTP
and, for AA Router targets, native agent clients. It is the workspace package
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

Mocked replays and the record orchestrators check the selected agent clients
against `clients/pins.json` before starting the proxy, target or any cell when
`AA_ROUTER_INTEGRATION_ENFORCE_CLIENT_PINS=1`. Record runs always enforce those
pins. Direct live runs also require the pins, even with the flag unset or set to 0.
To use another client version for a paid run, update `clients/pins.json`.
Replay without the flag permits version drift. Clients excluded by the
scope, static limitations or unavailable routes are not probed.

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

Evidence levels: a curl cell captures route headers and passes at full
evidence; an agent-client cell passes at reduced evidence. Codex's tool turn
requires an observed native command item with exit code zero and accepted
stdout evidence, followed by the matching answer. A post-tool answer alone does not
pass; the attempt records `tool_evidence: "native_item"`.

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

Provider-native mode requires curl. Router mode additionally requires `uv`,
Codex, Claude, and Copilot, and the agent tool turn every client in
`clients/pins.json`: `node clients/install-pins.ts --bin-dir <dir>` installs
them all, and puts the Python tools and the Grok Build binary in `<dir>`, which
must be on `PATH`. It installs global npm packages, so run it in a container or
on a throwaway runner. Router mode automatically creates a locked Python 3.12
Stirrup environment beneath `.local`; no global Pydantic or Stirrup install is
required. The `AA_ROUTER_CODEX_BIN`, `AA_ROUTER_CLAUDE_BIN`, and
`AA_ROUTER_COPILOT_BIN` overrides remain available, and each agent in
`clients/headless-agents.ts` takes its own (`AA_ROUTER_OPENCODE_BIN`,
`AA_ROUTER_GROK_BUILD_BIN`, ...).

Use Vitest's native name filter for focused investigations:

```sh
pnpm integration:endpoint -t '::(gpt-6-luna|gemini-3\.8-flash|claude-haiku-5-5)::'
pnpm integration:endpoint -t 'non-agent-one-shot.*curl.*gpt-6-luna'
pnpm integration:endpoint -t 'claude-haiku-5-5.*best_effort' --retry=1
```

The suite runs one Vitest worker with a bounded concurrent cell pool. Native
clients retain bounded turns and timeouts.

Copilot compaction requires a successful native completion event. When the
headless process closes its output early, the verifier also checks the same
session's on-disk event journal for an applied checkpoint. A summary or a
cancelled checkpoint alone leaves the case failing.

The mocked Copilot Chat native-compaction cell for strict `gemini-3.8-flash` runs
in phases: induce compaction in the test window, require
`session.compaction_complete` with `success: true`, then resume the native
session for exactly one tool execution and its post-tool answer. That
continuation uses the model's authoritative advertised context window;
the reduced window is only for inducing compaction, and no further
compaction may start during the judged tool turn.

The same cell checks custody separately through each gateway variant's HTTP boundary:
the original prefix restores the real recorded signature with one provider
dispatch, while a compacted prefix must receive a strict 422 without
dispatch. Both probes share the cell's request budget and admission evidence.
Restoring a signed call after the client compacts its preceding history is
separate product work; this harness contract does not change that refusal.
The whole-cell refusal exception is retired only for this changed mocked
contract. Ordinary/live runs retain the exception: passing the fresh tool
turn does not prove signed-tool restoration after compaction is supported.

Each cell's client reaches the target through a loopback proxy that counts
its requests. A client that goes over its scenario's request budget
(`config/request-budgets.ts`: 40 for native compaction, 20 for a tool turn,
and a few for each non-agent scenario) is refused and stopped at once, and the
cell fails with `request budget exhausted` instead of running to its process
timeout. The budgets sit well above what a green cell sends, so only a client
that keeps re-sending reaches one.

Codex reaches nothing but loopback and its target. It runs with its own
switches for the traffic it starts by itself turned off: plugins, analytics,
metrics and the update check (`clients/codex-egress.ts`). Its outbound traffic
goes through a loopback proxy that refuses and records every other connection,
and a run that tried one fails as `client_execution_failure`, naming the
hosts. Without these, pinned Codex 0.152.0 tries chatgpt.com, ab.chatgpt.com,
github.com and api.github.com on every run.

The guard only sees traffic that honours the proxy variables. One check at the
network level, on 2026-09-28, covered what it can't see: pinned Codex 0.152.0
ran one turn under a macOS sandbox that denies every non-loopback connection.
With the switches and the guard it finished the turn, with no sandbox denial
and no proxy attempt. Without either, the sandbox logged its denied
connections. `codex --version` made no connection. On 2026-12-11, Codex
0.177.1 completed the same loopback-only turn with one provider request and
zero proxy attempts. The sandbox also denied a separate non-loopback control.
A new Codex pin repeats the check.

Agent clients run from an empty temporary directory outside the checkout.
Codex puts the `AGENTS.md` files above its working directory into every
request, and Claude Code and Copilot put the repository's git state there, so
a checkout working directory would make request sizes, and the replayed token
usage that follows them, depend on this repository's documentation and
branch.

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

Codex's `exec --json` stream reports neither compactions nor token counts, so
a Codex compaction cell reads both from the session rollout Codex writes under
its `CODEX_HOME`. A settled session compacts at most twice and leaves less
than the auto-compact limit behind each time. A session that compacts a third
time is stopped, and a cell whose session leaves the limit or more behind
fails as `Codex post-compaction estimate N ≥ threshold T`, rather than timing
out in a loop of compactions. The row's `client_compactions` lists each
compaction's reported usage before it and Codex's own estimate after it.

Codex keeps every user message through a compaction, so a Codex cell pads
its context with a tool's output instead of a long prompt: its one seed turn
has Codex read a 48,000-character padding file from its working directory,
then answer READY. A compaction drops the padding, so the tool turn that
follows starts well under the limit. Codex cells run with a 32,000-token
window and a 14,000-token compaction limit (`config/compaction.ts`). The
limit comes from measured sizes: it is more than 1.25 times what a Codex
compaction keeps (about 39,500 characters of instructions, tool schemas,
Codex's own skills, environment context and the two prompts, or 9,900 tokens
at the replay double's four characters a token) and less than 0.75 times what
the context holds with the padding in. Every Codex cell runs with its `HOME` in
the cell, so the skills an operator installed under `~/.agents` never reach a
request and the floor is the same on every machine. The sizes, and the tool output
limit Codex needs to take in the whole padding, belong to the Codex version
in `clients/pins.json`. The other clients keep the 16,000-token window and
8,800-token limit.

On both compiled targets, compaction cells are sized from the Codex
discovery row of the model actually sent, which must advertise exactly the
window compiled authority seals (with a compaction limit of
⌊window × 55 / 100⌋), and no window where none is sealed.

The mocked matrix uses the `mocked-phased` contract. Its one strict Copilot
Chat Google compaction coordinate is
`agent-native-compaction-phased::copilot-cli::chat-completions::gemini-3.8-flash::strict`:
it completes native compaction, then starts a fresh tool turn at the sealed
continuation window and checks tool custody. Ordinary and live runs retain
`agent-native-compaction::copilot-cli::chat-completions::gemini-3.8-flash::strict`,
which attempts signed-tool restoration. The retired route's approved limitation
is historical evidence, not an approval for the new coordinate.
The phased cell has no exception and proves only the phased mocked contract;
it does not prove that ordinary restoration works. The matrices have distinct
manifest hashes and `matrix_contract` stamps. Removed coordinates are absent
from the new manifest; historical matrices require their source revision.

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

## Coding agents on every model

`coding-agents.integration.test.ts` runs each coding agent's real client on
every eligible host of each model, through the self-host gateway with real provider
keys. It makes paid calls, so run it only with authorization, and only in a
container or on a throwaway runner, because it starts the real agents.

Each test uses the same setup as Connect, with an isolated home and workspace.
Headless flags handle approvals and structured output. The gateway enables
only the selected provider for a named model or an explicit
`<agent>/aa/<router>@<host>` pair. A router without a host keeps all providers.
The runner validates every serving deployment and reports the client API,
reasoning, declared tools, search setting and request IDs in the run artifact.
A missing credential or unavailable setup cannot earn a pass.

Choose one proof per run of `coding-agents.yml` with `mode`. For a local
run, use `CODING_AGENT_MODE`. Keep provider credentials outside the client
workspace. Run real agents only on disposable, isolated runners.

| Mode              | Required evidence                                                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smoke` (default) | Read a fresh number from a file. Return that number and the requested fact in the final visible answer.                                                                                                   |
| `uuid`            | Write and execute a Python file. A Python startup hook observes the file hash, fresh UUID and stdout. Require the same UUID in tool output sent back through the gateway and in the final visible answer. |
| `search`          | Complete a hosted web search and return the correct title and official RFC Editor URL in the visible answer. A URL fetch alone cannot pass.                                                               |

UUID and search require explicit pairs in the workflow and run once each.
Only a live UUID proof establishes coding compatibility. All clients get the
same task. The saved `proof.py` must generate its own UUID on each run and
print only that value. If the agent runs it more than once, the visible final
answer must report the last execution’s UUID without any earlier values.
Cline must complete its run with that answer. Progress messages and attempts
to submit cannot substitute for the completed result. Generating a UUID in
another command and copying it into the program fails even if the tool
output and final answer match.

The observer keeps its hook and named pipes beside the disposable project
so directory scans cannot accidentally read its pipes. Codex and DeepSeek
Harness need them inside the writable workspace mount. Mirror’s daemon
drops `PYTHONPATH`, so its worker loads the same hook through Python’s user
site inside the disposable home. All layouts verify the same program,
interpreter, file hash and output. The observer resolves the interpreter’s
script argument against its actual working directory. A file of the same
name outside the project cannot supply the receipt.
The summary and `results.json` distinguish a missing file, an unwitnessed
execution, incorrect program output and conflicting or missing final answers.

Search is separate.
For RFC 9110, the official link can point to the document, its RFC Editor
record or the [STD 97 record](https://www.rfc-editor.org/info/std97/), which
lists HTTP Semantics as its only RFC. The visible answer must include the
title and an official link even when the provider supplies an annotation.
The search check ties the completed operation to the client’s answer, including
a search handed back through a matching tool result. An assistant resuming
after a tool call is insufficient evidence of success. The workflow summary
and `results.json` report execution, answer correctness and structured citation
fidelity separately. Only the first two determine the search result. Citations
may point to the official document, a Google redirect (destination unverified)
or another source. Missing or unverifiable citations are reported explicitly.

A separate billing check matches the completed search to the serving
deployment and request ID. It counts units from the serving provider’s
response before translation, then checks the gateway’s unit count and
reprices the usage at settlement. For example, one Google Search invocation
can include several distinct queries, and a failed Messages search is free.
A later answer can have a different ID. Only the count is saved from this
observation. Missing evidence leaves billing unverified.
An unverified or mismatched charge fails the accounting check and leaves
the functional search result visible. If a gateway fails to shut down,
the job still saves known charges after the other gateways finish and
reports the shutdown error. The offline streaming regression
uses a simulated Responses client and Google provider. The paid check uses
the actual pinned client.

Use `offline=true` for recorded provider replies without paid traffic.
Without selectors, the paid plan checks changed routes or pins and adds a
small representative set when shared harness code changes. `full=true`
covers the standard named pairs and mixed routers. Select provider-isolated
routers explicitly.

The credential-free coding proof runs with
`pnpm -C packages/gateway-dashboard test:clients` after building the references
and installing the pinned clients.
Each real client writes and runs a program through the local gateway. The
loopback provider releases its final reply only after the tool returns the UUID
recorded by that execution. The endpoint unit suite separately exercises each
built-in router with one candidate Group ready at a time. For a Group with
function-tool support it asserts that the declaration reaches the selected
deployment and the returned call names that tool. These results cover
client and routing regressions. Live compatibility evidence comes from paid
provider sessions.

For the full offline intersection, run `pnpm -C packages/gateway-dashboard test:client-groups`
from `typescript/` after the same setup. Each cell launches the real client against the
router address with only one eligible Group's deployments ready. The test verifies
the native provider recording, execution receipt, final UUID and gateway serving
receipts. The inventory uses each Group's API, tool support, the router's rankings
and the dashboard's client compatibility rules. The CI workflow's `offline` option
runs the full matrix without provider keys and uploads the per-cell Vitest reports.
For a single case, pass `-t '<agent> / <router> / <group>'` to the local command.

`matrix/coding-agent-pairs.ts` derives the pairs from the compiled catalogue:
a deployment must accept both function calls and automatic tool selection
on the same operation, on an API the agent uses. This applies to router
candidates too. A pair without such a route is unsupported and stays out of
the sweep. `run/coding-agent-setup.ts` also checks the gateway profile.

Pi's optional `pi-require-tool.mjs` extension forces a sequence of tools.
The sweep never loads it. Treat results with that extension as workaround
evidence only. The same applies to a diagnostic that restricts Copilot to
the shell. Keep the ordinary setup failure visible in either case.

Name the pairs to run. `*` matches anything, and a pair without its host runs
on every host:

```sh
CODING_AGENT_PAIRS='codex/openai/gpt-6-luna@azure cline/*@groq' \
  pnpm exec vitest run --config vitest.coding-agents.config.ts
```

The runner reserves an estimate for each concurrent pair against
`CODING_AGENT_BUDGET_USD` (default 5). Search mode includes one hosted unit
where priced. Multiple queries, retries and running pairs can exceed this
estimate. The budget controls which pairs start. It cannot cap an invoice.

The workflow totals gateway-priced usage once per shard, including retries.
It reports search fees separately within that total, distinguishes an
explicit zero from a missing rate, and lists errors without usage and
missing reports. An unpriced call or search unit stops new starts on that
shard, even when the token cost is known.
Provider discounts, allowances and unpublished queries can change the bill.

Smoke tests get up to three attempts of 90 seconds each. Each attempt uses
the same provider setup, tools and task with a fresh number. A diagnostic
run that changes the tool menu or forces a tool choice cannot earn a pass.

Two outcomes are warnings, not failures:
`capacity`, when the host stays too busy, and `provider-unavailable`, when the
host's account is closed, it has withdrawn the model, or Connect has no available setup. Read the reason in the report before classifying the limitation.

## Layout

Everything the suite needs lives in this directory. `scripts/` holds only
executables, and the offline unit tests run under `pnpm test`.

| Directory    | Holds                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `config/`    | Path, timeout, request-budget, marker and compaction constants. Leaf modules with no project imports.                                 |
| `matrix/`    | The matrix: dimensions, cell construction, static limitations, and the expected-rejection rules.                                      |
| `scenarios/` | Protocol-shaped request bodies, prompts, and pure readers over native client event streams.                                           |
| `clients/`   | One driver per client (curl, Codex, Claude, Copilot, Stirrup, and the headless agents), the process spawn helper, and the dispatcher. |
| `run/`       | Target derivation, credentials, preflight, the managed Python environment, and the run orchestrator.                                  |
| `report/`    | Failure classification, the evidence store, run artifacts, and the `RESULTS.md` generator.                                            |
| `mock/`      | The record/replay pilot: the loopback provider double, checked-in fixtures, and the mockgen/mocked/compare/watch entry points.        |
| `targets/`   | Compiled Worker and in-process gateway drivers, their capability descriptors, slug bindings, and `serve`.                             |
| `unit/`      | Offline native-Node `*.test.ts` fixtures; Vitest collects only the matrix entry point.                                                |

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
admission (Copilot's Chat compaction request, for one, carries a tool the
Chat decoder refuses with 400), so it reached no member and leaves the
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

A served tool call follows the request too. Pinned Codex offers
`gpt-5.6-luna` no top-level tools: an `additional_tools` item declares a
`functions` namespace whose custom `exec` tool takes code
(`clients/codex-code-mode.ts`). A request that offers that `exec` and no
`exec_command` function is served its tool call as a code-mode `exec` call
running the same command, and a recorded code-mode call is served as a
function call to a request that offers `exec_command`, so one fixture serves
both. A provider only calls a tool the request declared, so a served call
that names any other tool, after retargeting, is a replay mismatch too.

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
`non-agent` (145 cells), `agent-tool` (72), `compaction` (62),
`codex-seed` (the historical Worker seed cell, now refused before dispatch on compiled),
`fast-members` (11 retained member-recording coordinates), `live-record` (42
retained native and xAI coordinates with tighter request budgets),
`live-record-followup` (4 transcript coordinates), `live-followup` (9 compatible
Responses coordinates), `live-members` (5 retained member coordinates),
`live-member-responses` (one retained OpenAI Responses compaction),
`agent`, and
`all` (every selected non-static cell; the static rows also execute so their audit rows are
recorded). The `aa/xai` and `aa/glm` Groups ride the OpenAI-compatible
adapter; the loopback double fronts xAI and Fireworks like every other
provider, from the recordings of the live-record run. Cells listed
in `COMPILED_PINNED_CELLS` (`mock/scope.ts`) never
execute in a mocked run: their live behavior is non-green for
recorded, documented reasons a success-serving replay cannot reproduce (the
CLI clients' native compaction loops and claude-cli's adaptive-thinking
admission rejections). The
comparator reports them as PINNED and asserts nothing; removing entries as
the underlying limitations get fixed is the ratchet.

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
`node mock/generate-fixtures.ts --prune` removes orphans; it accepts
`--fixtures <dir>` for a custom store. Coverage is checked
before generation prunes or writes, so orphan-only and empty fixtures cannot
stand in for missing recordings.

Codex's padding turns follow the same rule: its seed turn reads the padding
once, its seed answer calls no tool, and its padding summary never repeats
the tool marker.
Volatile provider fields are normalized at generation time (deterministic
ids, fixed timestamps, zeroed token usage, encrypted reasoning and thinking
signatures reduced to placeholders), so regenerating from a fresh record
run produces an empty diff when provider behavior is unchanged. The replay
server recomputes the dynamic fields per request: the model echo, a unique
response id (the continuation store keys on it), token usage estimated from
the request and served text (which is what drives replayed compaction to
trigger exactly like live traffic), and agent tool calls retargeted to a
tool the requesting client actually advertises, top-level or in
`additional_tools`; a Codex seed call becomes a read of the padding in the
cell's workspace. A retargeted call's recorded arguments are never served, so
the generator doesn't commit their working directory. Streaming exchanges
record by folding the provider's SSE into the terminal JSON and replay by
synthesizing a valid stream per that provider's parser grammar. Set `AA_MOCK_DEBUG=1`
to trace served classifications.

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
node mock/fold-red-run.ts --run .local/runs/<run id> \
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

Claude Code's summary requests share one `agent-summarize` fixture key
wherever the client compacts, so a turn-start summary would replay into a
mid-turn compaction. Don't fold `+thinking` `agent-summarize` entries until
the key tells the two apart.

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
Ordinary record versus phased replay requires that explicit intersection: the
278 shared non-static identities are compared, while neither distinct Copilot
compaction identity is paired or claimed as parity. Historical legacy
gateway stamps are refused by current tooling; interpret them at their recorded
source revision.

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

Seven xAI coordinates retain Responses transcript replay,
Stirrup include and finish handling, the Messages projection, and Codex's strict
tool/compaction refusals. These additions preserve the upstream recording and
refusal contracts; other xAI client/model permutations remain unselected.
All 32 runnable DeepInfra direct-host coordinates remain selected.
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

Agent tool turns assert on the client's own events. Codex, Claude Code and
Copilot must run exactly one native tool call whose output carries
`AA_MATRIX_TOOL_731`, then answer with the marker and the statement that 97 is
prime: `isPostToolAnswer` in `scenarios/agent-events.ts` accepts "97 is prime"
and "97 is a prime" (so "97 is a prime number" passes) and rejects "97 is not
prime" and "197 is prime". Other phrasings join only on live evidence. Stirrup
must call `finish` with the marker in its reason.

The other coding agents the gateway dashboard sets up (OpenCode, Pi, Grok
Build, Kimi Code, Mistral Vibe, DeepSeek Harness, Mirror and Cline; Cursor
has no headless mode) run the same tool turn from `clients/headless-agents.ts`,
each configured as the dashboard's generated setup configures it and pinned in
`clients/pins.json`. Each runs one strict cell per API that setup speaks:
`openai/gpt-6-luna` for Responses, `anthropic/claude-haiku-5.5` for Messages,
and `deepseek/deepseek-v4-flash` for Chat Completions, since the dashboard sets
an agent up on Chat only for a model whose providers speak Chat themselves.
Each must run exactly one tool whose output carries the marker,
then answer as above. Cline ends its run with its
finish tool, `submit_and_exit`, whose submission must carry the marker. Mirror
runs in its `acp` mode (`clients/acp.ts`), which reports the tool calls its
`exec` mode does not print. It takes no request headers, so its requests get
the selected route's default fidelity policy. Check the applied policy in the
response before treating a run as evidence for `strict`.
Each agent's update checks, telemetry and side requests (session titles, turn
summaries) are switched off where it has a switch. Grok Build has none for its
session title, so its title model points at a loopback URL that refuses it, as
does the model listing Mirror's `acp` mode fetches from its provider's base
URL. Cline polls for feature flags whatever its telemetry switches say;
`E2E_TEST=true` keeps that poll local. Any other traffic outside loopback goes
through a local proxy that refuses it, and a run that tried any fails its cell,
as Codex's does.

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

Mocked Claude native-compaction failures also include
`client_compaction_diagnostics` in the attempt row. Bounded session snapshots
after each seed and after failure retain record IDs, parent links, content
lengths/hashes, and parse/truncation flags before temporary-session cleanup.
They exclude raw conversation content, paths, and credentials; successful,
recording, and live runs do not publish these diagnostics.

## Compiled coding-client review path

`clients/compiled-client-driver.ts` is the separate three-turn coding-review
path. Its six reviewed coordinates are bound against installed compiled Group
authority by `targets/compiled-client-routes.ts`; they are not cells in the
matrix above. Native synthetic execution uses fixed scripted
tool/text replies and proves transport/replay only. Google and Chat native
fixtures also exercise admitted cross-route requests. A rejected rich tool
output or unreviewed cross-native cache carrier remains unsupported evidence,
not a successful client review.

For controller-owned execution, the same CLI loop uses
`startControlledCompiledClientTarget` and the existing observer HTTP server.
`controlled-client-http-v2.ts` connects its public gateway handler to
`createControlledClientRequestPortsV2`. An invocation-local async context holds
the one-fetch callback; delayed work cannot borrow a subsequent reservation.
The actual public response pipeline must finish before lifecycle handoff.
Each client terminal then runs a synchronous reviewed oracle inside the final
request's reservation, and the next process starts only after settlement.
Disconnect, rejected ingress, non-2xx delivery, and exhausted call caps stop
the case. The gateway uses synthetic credential placeholders; actual credential
custody and provider transport remain with the existing controller composition.

Controller-owned mode deliberately does not accept canned terminal text or the
synthetic four/five-call count. `startReviewedControlledClientTarget` installs
its concrete three-turn oracle: a bounded JSON report must match the fixture's
defect and image marker, while native requests must prove linked file/image
results and retained prior reports and turn markers (or exact observed Responses
continuation). Later client turns must use no tools. The prompt supplies the
report schema without supplying the defect values or image marker. A malformed
report has a distinct closed failure code. The existing control composition must
wire its native observer before credential release and wrap native responses
with its bounded identity tap.

The HTTP/controller tests use injected process output, not real CLI binaries;
they do not establish semantic image
understanding, live provider success, or permission to run providers. Actual
clients require a fresh reviewed, source-bound packet, and live execution
requires its separate release. Keep historical failed packets and receipts.

A controlled target's `stop()` closes admission, cancels and drains outstanding
requests, then invokes the controller's idle-only cancellation transition. Await
that promise before finalization; repeated calls share the same drain. Idle
cancellation creates no reservation and preserves any settled calls. Successful
terminal runs stay successful. The finalizer still rejects unsettled or
nonterminal runs.

For actual-client orchestration, use `classifyClientReviewFailureV2` and
`finalizeClientReviewEvidenceV2` from the private live-conformance package after
cleanup/drain. Put the latter in the outer failure path so a secondary evidence
finalization failure cannot mask the original closed client failure. Its summary
is diagnostic only: unavailable controller evidence means null counts, and
process-cleanup uncertainty remains `unknown`. No raw process errors or payloads
belong in that summary. Historical failed packets remain immutable; a repaired
runner needs a fresh source/closure/packet identity and separate execution release.

### Direct Groups

The mocked-only `direct-groups` scope's cells are outside the ordinary
representative matrix and its manifest hash. It covers Sol Responses with Codex,
Copilot and curl, and Sonnet 5 / Opus 5 / Fable 5.1 Messages with Claude Code and curl,
under strict and best-effort fidelity. Agent cells use the existing tool-turn
scenario; Codex sends its default request without a reasoning-summary override.
Fable adds one-shot, transcript-replay and agent tool-turn cells for each policy,
using five fixtures generated offline from retained provider recordings.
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

### Provider pins

A cell may pin its Group to providers, as a caller does with the gateway's
`x-tokedex-provider` header. The cell's `providers` coordinate names them,
and its id ends in `::provider=<id>[,<id>]`, so the same tool turn pinned to
each host of a Group is a separate cell. The budget proxy between the client
and the gateway sends the pin on every request the cell's client makes, so
no client needs a header setting of its own, and the suite narrows the
cell's compiled route to the pinned members for its fixture needs, replay
fallbacks and scheduling.

The `provider-pins` scope (`matrix/provider-pin-cells.ts`) holds such cells
for hosts an ordinary session leaves replay-unready: Azure's tenant-named
hosts and Bedrock's SigV4-signed ones. Every member a pinned cell reaches is
replay-ready in that scope's sessions alone: it gets its slots and a
placeholder credential, and only the pinned cells reach it. A record run of
the scope loads only the pinned hosts' keys, their slot settings and a signing
host's companions (`AWS_BEDROCK_ACCESS_KEY_ID`, and `AWS_BEDROCK_SESSION_TOKEN`
when set):

```sh
export AWS_BEDROCK_REGION=us-east-1
AA_ROUTER_SPEND_LEDGER=<ledger> AA_ROUTER_SPEND_STOP_USD=<stop> \
  pnpm integration:mockgen --scope provider-pins --target gateway-compiled
AA_ROUTER_REPLAY_SCOPE=provider-pins pnpm integration:endpoint:mocked
```

The recorder buffers a signed answer, streamed or not, before the gateway
or a row sees it: a buffered one is scrubbed after decoding, as before, and
a stream that holds any trace of its signing material fails the exchange.
Bedrock InvokeModelWithResponseStream answers in AWS event-stream frames:
the recorder reads the Messages events they carry, and the replay double
serves a fixture in the same framing. The scope replays on the gateway
alone, since the managed Worker installs no SigV4 authorizer.
On Azure and Bedrock, the GPT-OSS 120B pins check two separate outcomes.
Codex requests cached search and must receive a 422 before either host is
called. Pi exercises the recorded Chat Completions tool and post-tool turns
on both hosts. A correct search refusal gives no credit for tool execution.
`matrix/provider-pin-cells.ts` says why a client or host is missing from it.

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

`fable-record` resolves three strict, native Messages cells for `claude-fable-5-1` on the normal compiled gateway: curl one-shot, curl transcript replay and Claude CLI tool turn. It bounds client requests to six (1 + 2 + 3), expects five provider calls and requires only `ANTHROPIC_API_KEY`. Use the reviewed QA command with the pinned Claude binary, a fresh spend ledger and the approved shared spend stop. Provider recording is separately authorized; this scope's offline checks do not run it.

The scope retains raw recordings under `.local/mockgen/<timestamp>/recordings.jsonl` and never writes fixtures automatically. Replay orchestration refuses this scope; offline scope resolution remains available for `fold-red-run.ts`. The five required keys are `one-shot`, `transcript-replay-turn1`, `transcript-replay-turn2`, `agent-tool` and `agent-post-tool`. Claude's Bash-only turn advertises no finish tool. No delayed live cell or compaction is needed.

The recorded direct replay family includes six Fable replay cells backed by reviewed QA evidence. Generate and review the five fixture additions before enabling the six Fable replay cells. Commit those fixtures and cells together after both gateway variant replays and their scoped comparison pass. The ordinary matrix is unchanged.

`fable-agent-record` selects only the strict Claude CLI tool-turn cell, with the same three-request budget and two required keys (`agent-tool`, `agent-post-tool`). Use a fresh ledger for an approved retry; preserve the earlier curl recordings and tripped ledger. Both recording scopes save redacted `claude-output.jsonl` (separate stdout/stderr) and `proxy-requests.jsonl` (method, path, digest, timing, status and forwarded/over-budget metadata) in the endpoint run directory. No request bodies or headers enter that proxy trace. Capture survives process errors and budget aborts. The original three-cell recording and the agent-only retry both keep raw provider recordings only.
