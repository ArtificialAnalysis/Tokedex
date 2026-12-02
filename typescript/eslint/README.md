# Static property access

`@typescript-eslint/dot-notation` is enabled through the lint-only
`tsconfig.eslint.json`. It covers maintained TypeScript source, scripts,
examples, and tests while using type information to retain bracket access for
opaque string-indexed maps and dynamic or non-identifier keys. Literal
`process.env` names are a narrow exception to that index-signature allowance:
they must use dot notation too.

Canonical IR models provider replay state as a carrier-specific field. Types
that cannot carry it declare `providerState?: never`, so canonical consumers
can read the field directly while a malformed or misplaced carrier remains a
schema-validation failure. Provider wire maps retain their explicit key
mappings; this rule does not introduce a key converter.

Lint first builds workspace references so type-aware lint sees current emitted
cross-package declarations. On this macOS workspace, ESLint before this rule
took 5.72 seconds wall time; the final `pnpm lint` gate took 15.42 seconds,
including that required build. The configuration test covers a formerly
unprojected example, a known static property, literal and dynamic environment
names, an invalid identifier, and an opaque `Record` map.
