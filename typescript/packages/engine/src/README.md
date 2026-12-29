# Engine source

This directory turns a sealed compiled authority into something a gateway can
serve: public Groups and ModelGroups, resolved by address, that admit a
request, run it against a provider and project the answer back into the
caller's dialect. The Node gateway and the Worker both call
it; neither re-implements it.

## Folders

Folders are listed bottom to top. At runtime a folder loads only folders listed
before it, which `boundary.test.ts` checks. Some type-only imports point up.

### `contracts/`

Shapes, errors and rules that everything else shares.

- `canonical-parameters.ts`: where each behaviour parameter sits on a
  canonical request.
- `attempt-budget.ts`: how many provider attempts a request has left.
- `failure-classes.ts`: the failures a Group or ModelGroup may move on.
- `receipts.ts`: what served a call, and `receiptMember`.

### `bindings/`

Which installed adapter and wire a deployment uses.

- `compiled-bindings.ts`: how catalogue ids select installed
  implementations. Catalogue bytes never load code.

### `files/`

Files kept at a provider.

### `continuation/`

Stored turns and tool replay.

### `groups/`

The admitted Groups and routers, and the limits on who may serve them.

- `compiled-group-errors.ts`: `CompiledGroupError`, the fidelity, provider
  and input refusals, and `COMPILED_GROUP_PUBLIC_REASONS`.
- `capture-method.ts`: binds a host's method once, so replacing it later
  changes nothing.
- `provider-limits.ts`: excluded providers and provider confinement
  (`assertProviderConfinement`).
- `approved-groups.ts`: `CompiledPublicGroup`, `CompiledPublicModelGroup`
  and the approval records behind them.
- `model-group-scope.ts`: the plan a ModelGroup request walks: the scope,
  the attempt budget, named fallbacks and the provider layers.
- `owners.ts`: which side serves each Group. A router can take members another
  configuration owns: the owner supplies keys, eligibility and execution, and
  the router keeps the turn's state through `ModelGroupOrigin` in
  `model-group-scope.ts`.

### `credentials/health/`

Which keys are cooling down. It imports only `@tokedex/core`.

### `credentials/`

Which keys a call may use.

- `credential-candidates.ts`: the frozen copy of the keys a host lists for a
  deployment, and signing with one of them.
- `credential-pins.ts`: which key a continuation is tied to.
- `call-context.ts`: the frozen copy of a call's context, and what the call
  learns about its keys.
- `provider-failures.ts`: which provider failures move a call to another
  member or key (`compiledFailure`).
- `key-health.ts`: the ids a key's health is kept under, and what holds a key
  back.
- `key-selection.ts`: which keys a call may sign with for a deployment, and in
  what order (`KeySelection`).

### `host/`

What a host hands in, what a call carries and what discovery lists. Types only.

- `engine-ports.ts`: the ports a gateway supplies.
- `execution-context.ts`: what one call carries.
- `inventory-types.ts`: what discovery lists.

### `admission/`

Whether a member can serve a request, and what changes on the way.

- `request-admission-marks.ts`: what admission records about a request
  object, and `carryRequestAdmission`, which copies it to the request's copies.
- `hosted-search.ts`: how a Group grants, translates or refuses hosted web
  search.
- `request-state.ts`: what a request carries (replayed provider state,
  round-trip tools, requested capabilities) and the tool-control checks.
- `replay-state.ts`: native replay state, foreign and carried reasoning, and
  continuation domains.
- `tool-projection.ts`: what a Group does with a tool family its provider
  can't carry: project it, approximate it or refuse it.
- `fidelity-decisions.ts`: the degradations a request may take, the refusal
  when it may not, and the errors a caller sees in each case.
- `behaviour-admission.ts`: `assertRequestBehavior`, which checks a request
  against a Group's reviewed behaviour, and the effort, thinking and summary
  defaults it applies.
- `client-profiles.ts`: what each Group offers a client dialect: discovery
  rows, model details, context windows, ranking effort slots and routes.
- `router-continuation.ts`: the continuation namespace and store of a
  ModelGroup.
- `candidate-refusals.ts`: the refusal a caller gets when every member
  refuses.
- `slice-request.ts`: the request prepared for one of the provider APIs a Group
  speaks, and prepared again for a member on another.
- `member-request.ts`: the request one member would be sent, and whether that
  member admits it. Plain functions: they read no keys and no ports.
- `member-eligibility.ts`: which members can serve a request now, in what order,
  and the refusal when none can (`MemberEligibility`).

### `loading/`

Turning a compiled catalogue into Groups and routers.

- `group-loading.ts`: checks the sealed authority and builds the public
  Groups and ModelGroups (`compileGroups`, `admitCompiledGroups`,
  `admitInstalledRouters`), and restores build-validated ones.
- `group-directory.ts`: the Groups and routers a configuration admitted, and
  which of them a request may reach (`GroupDirectory`).
- `foreign-members.ts`: splices the members another configuration owns into the
  routers that name them (`placeForeignMembers`).

### `affinity/`

What ties a follow-up to a server, a key or a file account.

- `compiled-tool-custody.ts`: tool custody. It keeps a replayed tool call's
  provider state (today, Gemini's thought signature) on the router, keyed
  to the caller, and restores it on the next turn, or refuses or degrades
  by name when it can't.
- `file-affinity.ts`: ties a request that names provider files to the one
  account that can read them (`FileAffinity`).
- `serving-receipts.ts`: the receipt of who served a turn, and whether a
  receipt a follow-up brings still names a target here (`ServingReceipts`).
- `continuation-affinity.ts`: what an earlier turn's leases tie a follow-up to
  (`ContinuationAffinity`).

### `fallback/`

Fallback a provider runs inside one call.

- `native-fallback.ts`: fallback a provider runs inside one call: whether a
  request may use it, and how its outcome is observed (`NativeFallback`).

### `routing/`

Which model and provider come next.

- `transport-selection.ts`: which of the Groups that serve one model on one
  interface takes a request (`TransportSelection`).
- `pin-servability.ts`: whether anything can serve a request whose caller names
  its providers, and which could instead (`PinServability`).
- `model-group-plan.ts`: ranks a router's members for a request, admits each one
  and decides whether a failure moves on (`ModelGroupPlanner`).

### `batch/`

Native Batch jobs.

- `batch-dispatch.ts`: Native Batch jobs and the file account they read from
  (`BatchDispatch`).

### `discovery/`

What a host can list and inspect.

- `compiled-router-metadata.ts`: the small router-metadata envelope a gateway
  admits before decoding a request.
- `group-inventory.ts`: what a host can list: the Groups, routers and
  deployments, and which could serve a call now (`GroupInventory`).
- `request-inspection.ts`: how a request would be served, without serving it:
  which deployments admit it, and whether its tools are translated
  (`RequestInspection`).

### `execution/`

Running one admitted call.

- `key-walk.ts`: one deployment's provider over its keys, charged to the
  budget.
- `member-router.ts`: the router core runs over one Group's members and their
  keys, and the Groups a failure moves to next (`MemberRouter`).
- `call-options.ts`: what core is told about one call: its leases, retries,
  reports and receipt (`CallOptions`).
- `call-admission.ts`: admits one call before it is sent: its target, its lease
  and its tool custody (`CallAdmission`).
- `model-group-walk.ts`: tries a router's admitted candidates in order until one
  serves the request (`ModelGroupWalk`).
- `token-count.ts`: counts the input tokens a request would cost, on the
  deployment that would serve it (`TokenCount`).
- `buffered-response.ts`: serves a request whose answer comes back whole
  (`BufferedResponse`).
- `streamed-response.ts`: serves a request whose answer comes back as it is
  generated (`StreamedResponse`).

### `engine.ts` and `compiled-group-engine.ts`

The public classes and what builds them.

- `compiled-group-engine.ts`: the two public classes. `CompiledGroupEngine`
  holds the current `CompiledGroupConfiguration` and replaces it whole. The
  configuration builds the parts below, bottom to top, and forwards each call
  to one of them.

### `serving/`

One turn as every host serves it: decoding, sessions, disclosure and public errors.

Gateway variants build discovery documents from the admitted inventory; no separate
manual-routing catalogue or legacy self-host seed enters serving authority.

## How a call runs

`compile` builds one `CompiledGroupConfiguration` per authority. A gateway
calls `resolve` for the target, then `respond`, `respondProjected`,
`streamProjected` or `countTokens`, which start in `BufferedResponse`,
`StreamedResponse` and `TokenCount`. In the order a call meets them:

- **Loading.** `compileGroups` and `approvedModelGroups` (in
  `group-loading.ts`) check the sealed authority and build
  `CompiledPublicGroup` and `CompiledPublicModelGroup`, one per public
  address. The ModelGroup strategies' ranking inputs
  (prices, Intelligence Index) are read once here.
- **Preparation.** `MemberEligibility.preparedRequest` checks a request against
  the Group's reviewed behaviour (`assertRequestBehavior`, in
  `behaviour-admission.ts`): bound parameters and their domains, tool families,
  and replayed provider state.
- **Fidelity admission.**
  - `assertRequestBehavior` also decides what a request loses on this
    Group.
  - Strict refuses by name (`CompiledFidelityRefusal`, with a public
    reason from `COMPILED_GROUP_PUBLIC_REASONS`, both in
    `compiled-group-errors.ts`).
  - Best effort declares the reviewed degradations it applies, such as
    `thinkingSignatureOmission`.
  - `admittedFidelityPolicy` (in `behaviour-admission.ts`) picks the
    policy a Group serves, and `fidelity-decisions.ts` decides which
    degradations it admits.
- **Custody.** `CallAdmission` wraps a request in tool custody when the Group's
  contracts need it (`beginToolCustody`, `preparedCustodyRequest`).
- **The ModelGroup plan and walk.**
  - `ModelGroupPlanner.modelGroupPlan` ranks the members (`rankedCandidates`)
    and admits each one.
  - Members refused before dispatch are skipped. If every member refuses,
    the caller gets the first authored member's refusal
    (`AuthoredFirstRefusal`, in `candidate-refusals.ts`).
  - The walk (`ModelGroupWalk`, and `WalkFailures` in `candidate-refusals.ts`)
    moves to the next member only on eligible failures and within
    `maxRequestNativeAttempts` (`budgetExhausted`).
  - A stream never moves once it has committed output.
- **Streaming.** `StreamedResponse` buffers where custody or stored
  continuations need it, strips what the client dialect can't carry, and ends
  a failed stream with a public error.
- **Errors.** `CompiledGroupError` (in `compiled-group-errors.ts`) carries the
  kind a gateway maps to a status. `compiledFailure` (in `provider-failures.ts`)
  decides which provider failures a Group may fail over on: rate limits,
  unavailability, timeouts, transport errors, and the provider refusing the
  router's key (401 or 403) or account (402 or 412).
