# Tokedex CLI Guidelines

`@tokedex/cli` installs `tdx` and `tokedex`, an admin CLI for a running gateway. It calls the gateway's management HTTP routes with a bearer token: an admin key, or the token a browser sign-in (`tdx auth login`) saves to a profile. It never administers a gateway's store offline; that is the gateway's own `tokedex-gateway` verbs, and `src/gateway-administration.test.ts` keeps the old `local` command a usage error. Scripts and coding agents are first-class users: `docs-website/content/cli/scripts-and-agents.md` documents the contract they rely on (JSON output, exit codes, `--dry-run`, credentials), and a change to any of those updates that page.

## Code Review Rules

- Follow a saved profile through host overrides and browser sign-in. Check rejected input, echoed credentials, terminal escapes, JSON, stderr and output files. Flag cross-origin token use, unsafe file replacement or disclosure outside the intended one-time delivery.
- Compare a write with its dry run, then lose the reply or fail to save the result. Flag a preview that mutates state or an exit code or hint that invites repeating a possibly completed write. Check non-interactive execution cannot wait for a prompt.

## Architecture

- **One command schema.** `src/schema.ts` and the command families in `src/schema/` define every command: its arguments, options, constraints, environment variables, examples, output fields, and an operation with its id, effect (read or write), availability and the gateway routes it depends on. The parser (`src/parser.ts`), human and `--json` help (`src/help.ts`), `tdx schema --json`, shell completion (`src/completion.ts`) and the docs site's command reference are all derived from it. Change a command there first, then map its operation id to an implementation in `src/main.ts`. A hidden command stays dispatchable but is left out of help, schema output, completion, the reference and suggestions.
- **Availability.** An operation is `implemented`, `not-implemented`, or `session-only` when the gateway serves its route only to an interactive dashboard sign-in. The last two refuse before any connection, profile, credential or file is read, `--dry-run` included.
- **Errors.** Every failure is a `CliError` (`src/errors.ts`), printed to stderr as one JSON envelope, `{"error":{"code","hint","fix"}}`, with an exit code from 1 to 7. Codes and exit codes are a public contract that scripts branch on; `hint` and `fix` are prose for a person.
- **Fail-closed output.** A command sends one request, validates the raw reply, builds a projection under neutral field names, and masks that projection once together with the request and the whole raw reply (`src/masked-output.ts`, `src/output-mask.ts`). Any credential the request carried or the gateway echoed, anywhere in the reply, is replaced with █ in every output field. CLI-owned names and constants are restored after masking, because the masker erases values under secret-like names such as `key`. A reply too large to mask within the fixed limits is refused, not printed. New commands follow the same shape.
- **No echoed input.** The parser and diagnostics name only schema-owned names: rejected input can hold a misplaced credential, so it is never printed, not even in a "did you mean" suggestion.
- **Credentials and connections.** `TOKEDEX_TOKEN` is used for one run only and needs `--host` or `TOKEDEX_HOST`; `auth login` saves profiles under `$XDG_CONFIG_HOME/tokedex/` (or `$HOME/.config/tokedex/`), selected with `--profile` or `TOKEDEX_PROFILE` (`src/profiles.ts`). Saved credentials never cross origins (`src/http.ts`). `--host` takes an HTTPS origin, or HTTP only on a loopback address (`src/connection.ts`).
- **Gateway types, not gateway code.** Typed routes take `HttpRoute`, `HttpRequestBody` and `HttpResponseBody` with `import type` from `@tokedex/gateway/http-types`, a path in `tsconfig.base.json` to the gateway's built `dist/http-types.d.ts`. Routes outside that type are validated by hand in their module. `src/http-type-coverage.test.ts` reports which schema routes the gateway's type names, and fails on an unknown route or a contradictory classification. At runtime the CLI depends only on `undici`: the release check refuses a packed CLI that imports or depends on `@tokedex/gateway`.
- **Local launch.** The CLI manifest names the external executable package in `gatewayExecutable`. Install its exact matching version in the private runtime cache and run its bin with `--local`. Never import the server or take the package name from command input.
- **Second export.** `src/output-mask.ts` is also published as `@tokedex/cli/output-mask`. It is built on its own by `tsconfig.output-mask.json` and imports nothing beyond Node built-ins; keep it that way.

## Generated Files

Regenerate these rather than editing them; their tests fail on drift. From `typescript/`:

| Output | Source | Regenerate |
|---|---|---|
| `docs-website/content/cli/reference/` and `docs-website/src/lib/cli-reference-nav.mjs` | the schema, through `scripts/reference.ts` and `scripts/reference-markdown.ts` | `pnpm exec vitest run packages/cli/src/reference-docs.test.ts -u` or `pnpm --filter @tokedex/cli docs:generate` |
| `generated/guide.json`, shipped in the package and printed by `tdx guide` | `docs-website/content/for-agents.md` and the site navigation, through `scripts/bundle-guide.mjs` | `pnpm exec vitest run packages/cli/src/bundled-guide.test.ts -u` or `pnpm --filter @tokedex/cli guide:generate` |

Any change to a command's summary, description, options, examples or environment moves the reference. `scripts/gitleaks.toml` is gitleaks 8.30.1's default configuration with the two changes its header records; replace it from upstream rather than editing it.

## Tests

From `typescript/`, after `pnpm install` and `pnpm build:refs` (the tests use the CLI's and the gateway's built `dist` and import gateway fixtures):

```sh
pnpm exec vitest run packages/cli/src/keys.test.ts -t '<name regex>'
pnpm exec tsc -p packages/cli/tsconfig.tests.json   # the tests and scripts, which the build does not check
```

- Most tests call `run(argv, streams)` from `src/main.ts` in process. Others run the built binary against a real gateway on a loopback port, booted with a synthetic master key and upstream calls answered in process (`src/spend-gateway.test.ts`, for example), and are slow, so run the file you need.
- Every test file gets its own 0700 `TMPDIR` (`vitest.setup.ts`). It is a real path because profile custody refuses a root below a symlink, and macOS's default temporary directory sits below `/var`.
- Tests need gitleaks 8.30.1 on `PATH` (the release-scan tests in `src/main.test.ts` pack the package) and `fish` and `zsh` for the native completion tests. Nothing skips when they are missing.
- Use invented credentials only, shaped like the gateway's real ones (`src/masked-output.test.ts` shows how), so the masking tests exercise real token grammars.

CI installs gitleaks, fish and zsh, runs `build:refs` and the test typecheck, then runs the project. It also runs for changes to the docs-site sources the reference and guide read, so a docs change can fail it.

## Release

`pnpm --filter @tokedex/cli run prepublishOnly` (`scripts/release-boundary.ts`) packs the package as npm would and checks the extracted tarball. Run it before pushing a CLI change. It checks:
- that the files the manifest promises are there: `bin.mjs`, `dist/bin.js`, `dist/main.js`, `dist/main.d.ts` and `generated/guide.json`;
- every member, with gitleaks and the vendored rules;
- that no runtime file references the gateway.

The maintainers' CI sets `TOKEDEX_CLI_RELEASE_IDENTITIES` to the private list of deployment names, zones and hosts that the release scan rejects.

A `v*` tag publishes the CLI and SDK to npm with public access (`npm-publish.yml`, `typescript/scripts/npm-release.mjs`).
