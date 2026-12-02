# Provider runtime configuration

This private build package produces the runtime manifest for the reviewed
ProviderAPI set as a projection of the compiled provider configuration
(`@tokedex/provider-configuration`). The compiled artifact at
`typescript/catalogue/fixtures/expected/compiled.golden.v1.json` is the
authority for which Providers, ProviderAPIs, Models, Endpoints,
ProviderTenants, and Deployments exist, together with their origins, upstream
model ids, credential environment names, and native attempt limits.

The compiled artifact deliberately carries no wire-level facts. Those live in
one table, `src/reviewed-wire.ts`, keyed by the ids the compiled artifact does
carry: auth profile ids map to header spelling, trusted implementation ids map
to adapters, and each protocol maps to its operation paths, response modes,
and required version headers. The projection and the compiler's assertions
both read that table. The compiler refuses any ProviderAPI whose origin or
auth departs from the provider's own direct API. The rows were reviewed on
2026-08-31 against each provider's published API reference.

The generated `generated/provider-runtime.v1.json` is fully expanded and
deterministic; it contains no SDK selection, secrets, build metadata, user
policy, or connection policy. Its keys follow the compiled configuration's
spelling (`providerApis`, `providerApiId`).

## Tooling projection

This artifact remains a deterministic catalogue-tooling projection. The Node and
Docker gateways no longer translate it into a manual model table or seed it into
stored configuration. Their serving authority comes from
`@tokedex/provider-runtime-assets` and the compiled administration lifecycle.

Run `pnpm build:provider-runtime-config` from `typescript/` to regenerate the
artifact after the compiled configuration changes. Run
`pnpm check:provider-runtime-config` to fail if the artifact is missing or
stale.
