# Compiled catalogue execution

This directory turns a sealed compiled authority into something a gateway can
serve: public Groups and ModelGroups, resolved by address, that admit a
request, run it against a provider and project the answer back into the
caller's dialect. The Node gateway and the Worker both call
it; neither re-implements it.

## Files

- `compiled-groups.ts` holds nearly everything. See below.
- `compiled-tool-custody.ts`: tool custody. It keeps a replayed tool call's
  provider state (today, Gemini's thought signature) on the router, keyed
  to the caller, and restores it on the next turn, or refuses or degrades
  by name when it can't.
- `compiled-bindings.ts`: how catalogue ids select installed
  implementations. Catalogue bytes never load code.
- `compiled-router-metadata.ts`: the small router-metadata envelope a gateway
  admits before decoding a request.

Gateway variants build discovery documents from the admitted inventory; no separate
manual-routing catalogue or legacy self-host seed enters serving authority.

## Inside `compiled-groups.ts`

Start at `CompiledGroupConfiguration`. `compile` builds it once per
authority, and a gateway calls `resolve`, `respond`, `respondProjected`,
`streamProjected` and `countTokens`. The rest of the file serves those
calls:

- **Loading.** `compileGroups` and `approvedModelGroups` check the sealed
  authority and build `CompiledPublicGroup` and `CompiledPublicModelGroup`,
  one per public address. The ModelGroup strategies' ranking inputs
  (prices, Intelligence Index) are read once here.
- **Preparation.** `#preparedRequest` checks a request against the Group's
  reviewed behaviour (`assertRequestBehavior`): bound parameters and their
  domains, tool families, and replayed provider state.
- **Fidelity admission.**
  - `assertRequestBehavior` also decides what a request loses on this
    Group.
  - Strict refuses by name (`CompiledFidelityRefusal`, with a public
    reason from `COMPILED_GROUP_PUBLIC_REASONS`).
  - Best effort declares the reviewed degradations it applies, such as
    `thinkingSignatureOmission`.
  - `admittedFidelityPolicy` picks the policy a Group serves.
- **Custody.** `#beginToolCustody` and `#preparedCustodyRequest` wrap a
  request in tool custody when the Group's contracts need it.
- **The ModelGroup plan and walk.**
  - `#modelGroupPlan` ranks the members (`#rankedCandidates`) and admits
    each one.
  - Members refused before dispatch are skipped. If every member refuses,
    the caller gets the first authored member's refusal
    (`AuthoredFirstRefusal`).
  - The walk (`#walkable`, `#movesOn`, `WalkFailures`) moves to the next
    member only on eligible failures and within
    `maxRequestNativeAttempts` (`budgetExhausted`).
  - A stream never moves once it has committed output.
- **Streaming.** `streamProjected` and its helpers buffer where custody or
  stored continuations need it, strip what the client dialect can't carry,
  and end a failed stream with a public error.
- **Errors.** `CompiledGroupError` carries the kind a gateway maps to a status.
  `compiledFailure` decides which provider failures a Group may fail over
  on: rate limits, unavailability, timeouts, transport errors, and the
  provider refusing the router's key (401 or 403) or account (402 or 412).
