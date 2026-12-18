# Repository Guidelines

## Project Structure

Tokedex is the public code: the TypeScript SDK, self-host gateway, dashboard and CLI, the Python and Rust SDKs, the language-neutral contracts, the Docker, Compose and Helm distribution, the docs site, and their release workflows. It is developed and validated in Artificial Analysis's private repository and published here unchanged (**Upstream** below); `CONTRIBUTING.md` explains how to report issues. Read the nearest nested `AGENTS.md` before changing a subtree.

- `typescript/` is the reference implementation and a pnpm workspace (`typescript/AGENTS.md`). Packages and their colocated `*.test.ts` files live under `typescript/packages/`, provider clients under `typescript/packages/providers/`. Test-only Vitest projects with no package of their own live in `typescript/integration/`: the endpoint suite (`endpoint/`) and the self-host distribution (`self-host/`). The published catalogue is `typescript/catalogue/`; SDK examples are `typescript/examples/`.
- `python/` is the Python SDK, the `tokedex` distribution on uv (`python/AGENTS.md`). `rust/` is the Rust crate family on Cargo (`rust/AGENTS.md`).
- `conformance/` holds the shared vectors, fixtures, schemas and the SDK parity corpus (`conformance/parity/README.md`). Artificial Analysis maintains the design specifications upstream.
- `docs-website/` is the public docs site, a standalone Next.js project (`docs-website/AGENTS.md`). `docs/` holds maintainer notes: shared state, credential custody, hardening and embedding.
- `docker/` builds and verifies the gateway image; `docker/README.md` is its Docker Hub page. `compose.yaml` runs the single-replica gateway, `compose.self-host.yaml` the shared Postgres/Redis stack, and `helm/tokedex/` is the Kubernetes chart.
- `.github/` holds the workflows and composite actions (`.github/AGENTS.md` before changing them).
- `scripts/` is repository tooling: the cross-language SDK runtime checks (`scripts/sdk-runtime/`, with its own `AGENTS.md`), release tooling, and the pinned linter and gitleaks installers.
- The root `package.json` is only the no-Docker quickstart (`npm install && npm start`); its `postinstall` installs `typescript/`.

## Fix the cause everywhere it applies

The model, provider, client or SDK in a bug report is an example, not the scope of the fix. Before you fix a bug or a missing capability:

1. **Find the cause and the layer it lives in:** shared code such as the engine or a codec, a host's conventions, a shared contract, or a single catalogue fact.
2. **List everything else with the same gap.** Check the provider's other models, the model's other providers, the other client APIs, buffered and streamed requests, the gateway and all three SDKs. Search the code and query `typescript/catalogue/production/expected/compiled.v1.json` rather than guessing.
3. **Fix it at the most shared layer where the cause holds.** Treat one model or provider differently only when evidence shows that it behaves differently, and then as a catalogue fact (**The Model Catalogue**).
4. **Evidence limits what you enable, not what you check.** Each deployment needs its own evidence, so check the others with the same gap instead of leaving them alone.
5. **Report the scope** in the pull request: the cause, what shares it, and what stays unfixed and why. If only the reported case is affected, say how you checked. Don't add abstractions for cases that don't exist.

## Architecture & Dependency Boundaries

The TypeScript SDK facade and the self-host gateway converge on `@tokedex/engine`; the SDK and the gateway import the engine, never one another. `@tokedex/core` owns canonical provider execution and stays free of client-dialect, gateway and persistence concerns. `@tokedex/engine` owns dialect pipelines, planning, routing policy, execution seams and continuation/health interfaces. It is Web-runtime portable: `packages/engine/src/boundary.test.ts` admits only core, codecs, provider configuration, the provider packages and engine-local modules into its import graph, so no Hono, `node:` modules, SDK, gateway or database drivers.

The gateway owns HTTP framing, authentication and authorization, response headers, logging, error envelopes and backend composition. State interfaces live in `@tokedex/ports`; embedded implementations are the defaults, and Postgres and Redis sit behind adapters chosen at the composition root (`packages/gateway/src/runtime/backends.ts`). Database and adapter imports stay out of the engine and the gateway request path. The SDK is a public facade, not an internal dependency.

`@tokedex/engine`, `@tokedex/ports`, `@tokedex/gateway-http`, `@tokedex/provider-runtime-assets` and their dependencies (the graph `typescript/scripts/pack-sdk-dependencies.mjs` computes), and the `tokedex` Python package, are also installed from source by consumers outside this tree, so treat their public entry points as public API.

Per-model and per-provider facts (prices, limits, context windows, capabilities, effort ranges) come from the compiled catalogue. Runtime code holds no hand-maintained tables of them, and no quoted catalogue model id in runtime source under `typescript/packages/`. If the catalogue can't express a fact you need, stop: the catalogue has to be extended first (next section).

The architecture is TypeScript-first. Python and Rust use the TypeScript implementation and `conformance/` as behavior references. Each port has its own package boundaries and state adapters.

## Capability fidelity

Tokedex translates between APIs. Implement a faithful translation wherever the provider can deliver the requested behaviour, even if it uses a different representation. Preserve every requested capability or explicitly refuse the request. Apply this rule to the gateway and the TypeScript, Python and Rust SDKs for every client, including coding agents. It covers requests, responses, streams and subsequent turns.

- Under `strict`, translate only when the behaviour stays the same. Never switch a strict request to `best_effort` to make it succeed.
- Under `best_effort`, use only verified approximations approved for the deployment and caller API. Use the fidelity report to explain what changed and its consequences. A reviewed rule may omit a hint such as a prompt cache key. Never remove a requested capability, even with disclosure. For example, if the caller requires a tool call, a text description of the call cannot satisfy it.
- Check each enabled deployment against the original request before dispatch, including retries and fallback. Keep the router's usual ranking among compatible candidates. If none qualifies, name the unsupported capability and explain the caller's options. They can keep `strict` and change the request, client settings or model, or choose `best_effort` where a verified approximation exists. Leave that choice to the caller.

In embedded mode, an SDK that lacks a necessary translation must reject the request. In gateway mode, forward the intact request for the gateway to evaluate.

When translation support or its limits change, update the affected SDK and gateway guides and client setup instructions in the same change. Show the settings, explain what changes or is lost and tell users how to verify the result.

For each capability change, test the provider request and the result the client receives, including streaming and follow-up turns where applicable. Verify that unsupported requests never reach incompatible providers. If a provider fails after streaming starts, surface the failure to the client.

## The Model Catalogue

`typescript/catalogue/` and everything generated from it (the codec facts in `*.generated.ts`, `packages/provider-runtime-config/generated/`, `packages/provider-runtime-assets/generated/`, the docs data and the parity corpus) are produced by the maintainers' catalogue generator, which regenerates them in the same change as its reviewed inputs. Never edit them by hand: the next regeneration overwrites the edit. A catalogue change starts with those inputs; an issue is the route for anyone outside the team (`CONTRIBUTING.md`).

Each SDK builds from the merged catalogue: TypeScript through `@tokedex/provider-runtime-assets` (`sync-compiled-authority.mjs` runs on install and build), Python through `python/hatch_build.py`, Rust through `rust/crates/tokedex-catalogue/build.rs`. A catalogue delivery also moves the parity corpus, which pins the installed catalogue; the delivering pull request regenerates it.

## Build, Test, and Development Commands

- `cd typescript && pnpm install && pnpm build:refs` installs the workspace (Node 22.23.4+, 24.22.1+ or 26.12.1+, pnpm 10.34.9) and builds the package references that tests load from `dist`. Rerun `build:refs` after changing a compiled dependency.
- Every TypeScript suite is a Vitest project (the dashboard's browser suites are Playwright Test). From `typescript/`, `pnpm exec vitest run <file> [-t '<name regex>']` reruns a file or test and `pnpm exec vitest run --project <name>` runs a project. A package's project is its package name, such as `@tokedex/engine`; `typescript/AGENTS.md` lists the others. Vitest strips types without checking them, so run `pnpm typecheck:tests` after editing tests.
- Set `AA_TEST_CONCURRENCY=4` to cap local test processes: every Vitest config takes it as `maxWorkers`. Unset keeps Vitest's default; anything but a positive integer is refused.
- `pnpm -C typescript exec vitest run --project @tokedex/gateway:database --project @tokedex/adapter-postgres --project @tokedex/adapter-redis` runs the Postgres and Redis suites. They start their own containers through Testcontainers and need only a local Docker.
- `cd typescript && pnpm build && pnpm test && pnpm lint` builds and runs every TypeScript project. See **Validation Loop** before running it all locally.
- Python, from `python/`: `uv sync --locked --all-extras`, then `uv run pytest <path>[::<test>]`, `uv run ruff check`, `uv run ruff format --check`, `uv run pyright` (`python/AGENTS.md`).
- Rust, from `rust/`: `cargo nextest run -p <crate> --test <file> <name>`, `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` (`rust/AGENTS.md`).
- Docs site, from `docs-website/`: `pnpm install --frozen-lockfile && pnpm dev` serves it on port 3939 (`docs-website/AGENTS.md`).
- `TOKEDEX_GATEWAY_IMAGE=tokedex-gateway:local docker compose up --build` builds and starts the single-replica gateway. `docker compose -f compose.self-host.yaml up --build` exercises shared Postgres/Redis state. Compose forwards provider keys by bare variable name, and `typescript/packages/provider-runtime-config/src/compose-credential-parity.test.ts` holds both compose files and the `.env.example` files to every credential the catalogue names.

## Coding Style & Naming Conventions

TypeScript uses two spaces, ESM with `NodeNext` resolution and explicit `.js` import specifiers, `verbatimModuleSyntax` and type-only imports, kebab-case files, camelCase symbols and PascalCase types; the repository's own ESLint rules are in `typescript/eslint/`. Python uses four spaces, snake_case, strict Pyright and Ruff's 100-character limit. Rust stays rustfmt-clean and Clippy-warning-free. Keep API terminology the same across the three languages.

A script that checks whether it is the main module calls `isInvokedAsMain` from `typescript/scripts/invoked-as-main.mjs` rather than comparing `import.meta` or `process.argv` with its own path: Node real-paths the main module, so a raw comparison is false under a symlinked path and the script silently does nothing.

Do not write issue-tracker IDs or task numbers (such as `#N`) into source, comments, test names, fixtures, specs, docs or file names: on GitHub a bare `#N` reads as an unrelated pull request. Say why the code is the way it is instead. Issue references belong in commit messages and pull request descriptions.

For documentation and reader-facing copy, follow the [Tokedex terminology guide](docs-website/STYLE.md#use-one-name-for-each-thing).

## Generated Files

Generated, recorded and frozen files get a `linguist-generated=true` rule in the root `.gitattributes`, so GitHub collapses them in pull request diffs; give them no `diff` or `merge` attribute. `typescript/catalogue/production/expected/compiled.v1.json` is deliberately left visible, because reviewers read it to see what a catalogue change does. Authored inputs and specifications stay visible.

## Compatibility Policy

Backward compatibility is not a default goal; do not add it speculatively. Prefer clean breaking changes: remove obsolete branches, deprecated aliases, adapters, migration shims and their tests, then update every caller, fixture, document and port in the repository. Preserve old behavior only when asked or when a documented external contract (a published SDK, CLI or image interface) requires it, and record the reason.

## Testing Guidelines

Add a focused test for every behavior change. When a fix covers a shared cause, test the shared rule with more than one affected case, not only the reported model or provider. Tests are framework tests only: `*.test.ts` under Vitest (Playwright Test for browser suites), `test_*.py` under pytest, and Rust `#[cfg(test)]` modules and `tests/*.rs` under cargo-nextest. Don't write a test as a script with its own runner. A test never skips because an environment variable or service is missing: give it what it needs (the database suites start their own containers) or keep it out of CI as a separately authorized live run.

Committed generated files are snapshot tests (`toMatchFileSnapshot`, or a generator's `--check`): CI fails a stale one, and `vitest run -u` on the owning project rewrites it byte for byte. From `typescript/`, after `pnpm build:refs`:

| Output | Project | Regenerate |
|---|---|---|
| `conformance/vectors/`, `conformance/schemas/` | `@tokedex/_test-suite` | `pnpm export:conformance` |
| `conformance/parity/` cases, authorities, goldens and manifest | `parity:gateway` | `pnpm exec vitest run -u --project parity:gateway` |
| the CLI reference pages (`docs-website/content/cli/reference/`) and bundled guide | `@tokedex/cli` | `pnpm exec vitest run -u --project @tokedex/cli reference-docs bundled-guide` |
| `docs-website/src/data/{errors,sdk-errors,model-catalog,example-models}.json` | `scripts` | `pnpm export:docs-data` |
| the endpoint suite's reviewed selections | `@tokedex/_endpoint-integration` | `pnpm exec vitest run -u --project @tokedex/_endpoint-integration replay-fixtures` |
| `conformance/native-wire.v1.json`, Python's IR and native wire types, and Rust's `public_wire` modules | checked for drift upstream | the maintainers' SDK type generators |

A canonical behavior change regenerates the conformance vectors, and a gateway behavior change regenerates the parity corpus. CI then holds the TypeScript, Python and Rust SDKs to the gateway's goldens: fix the port, or record the difference as a per-language skip in `typescript/packages/gateway/src/compiled/parity/skips.fixtures.ts` (`SKIPS`, with a ledger label and a reason). A skip must still differ, so a fix fails until its skip is removed.

Tests use independent input inventories or invented catalogues, not literal production counts or convenient model and provider names. Keep a test's title when you move or split it: `conformance/sdk-runtime/export-contract.v1.json` cites tests by name as evidence, and other reviewed records are keyed on test titles.

Ordinary tests are credential-free. Live provider runs (the SDK live suite, live endpoint runs and recording with `pnpm -C typescript/integration/endpoint integration:mockgen`) make paid calls and need separate authorization; never start one because provider keys are present.

### Coding agent compatibility

A coding agent should work through Tokedex using its ordinary provider configuration. If a model cannot support the agent's normal behavior, we should accurately report that limitation.

Apply [capability fidelity](#capability-fidelity) to the agent's ordinary requests, including helper and subagent turns. Configure the gateway URL, API key and model ID as a user would. Preserve the agent's usual tools, tool selection, system instructions and ability to take multiple turns.

Test the ordinary setup first. If Tokedex changes the agent's intended behaviour and an exact translation is possible, fix the translation and retest. If the ordinary setup fails, report the agent, model, provider, limitation and evidence, then check [which others share the cause](#fix-the-cause-everywhere-it-applies). A timeout or quota error alone leaves compatibility unknown.

Report a verified, user-selected configuration separately. Record the fidelity policy, the exact settings and their effect on functionality. A pass with those settings applies only to that configuration. Keep the ordinary result visible. Forcing a shell call or hiding tools just to pass a test is diagnostic only.

Preserve every requested provider-hosted web search or reject the request before incompatible dispatch, even under `best_effort`. Under `strict` require exact semantics. Under `best_effort` keep the router's usual ranking among compatible candidates, including on fallback. Use only verified translations and disclose cached-to-live search, public queries and potential fees. Preserve both a declaration and `tool_choice: "none"` or reject. Leave client-executed functions and requests without hosted search unchanged.

For an ordinary compatibility pass, require the agent to write a program, execute that same file and report the exact fresh UUID it printed with all requested capabilities intact. Check helper turns, retries and outgoing provider requests. A correct refusal is a passing regression test and an unsupported combination. Verify actual search execution and answer correctness separately from the UUID task. Report citation quality independently.

### Manual timing tests

Timing diagnostics tagged `manual` run on demand. Ordinary local runs and required CI select the rest of the suite. To run manual cases, keep the usual project or file filter and opt in with the runner's selector:

| Runner | Manual selection |
| --- | --- |
| Vitest | From `typescript/`, `TOKEDEX_TEST_MANUAL=1 pnpm exec vitest run --project <name> <file>` |
| Playwright | From `typescript/packages/gateway-dashboard/`, `TOKEDEX_TEST_MANUAL=1 pnpm exec playwright test --project <name> <file>` |
| pytest | From `python/`, `uv run pytest -m manual <path>` |
| Rust | From `rust/`, `cargo nextest run -p <crate> --run-ignored only -E 'test(=<full test name>)'` |

Use the test's normal build and fixture prerequisites. For example, the NGINX streaming recipe needs `TOKEDEX_TEST_GATEWAY_IMAGE` set to a built gateway image. Use a specific Rust test name because some unrelated tests also use `#[ignore]` and have separate artifact prerequisites.

## Validation Loop

CI is the full gate. A complete local run of every project, the endpoint replays, the browser suites and the self-host artifacts takes a long time on a machine shared with other worktrees, and that load times out timing-bound tests that pass in CI. Work in three tiers:

1. **While iterating**, run the failing test or file first, then the affected project or projects: `pnpm exec vitest run <file> -t '<name regex>'` and `--project <name>` from `typescript/`, `uv run pytest tests/<path>.py::<test_name>` from `python/`, `cargo nextest run -p <crate> <name>` from `rust/`.
2. **Before each push**, with `<base>` the pull request's base branch, `git fetch origin <base> && git merge origin/<base>` (never rebase or force-push) and resolve any conflicts: the base moves fast, and CI checks the merge, not your older base. Then run the few checks whose failure would cost a CI round trip:

   ```sh
   cd typescript
   pnpm build:refs && pnpm typecheck:tests   # Vitest never type-checks tests
   git diff -z --name-only --relative --diff-filter=d origin/<base>... -- '*.ts' '*.tsx' '*.mts' | xargs -0 -r pnpm exec eslint --no-warn-ignored
   pnpm --filter @tokedex/cli run prepublishOnly   # for CLI changes: scan the real packed release
   ```

   Then regenerate every committed output your change moved (the table in **Testing Guidelines**); CI fails on drift in all of them. For workflow changes, `scripts/install-linters.sh <dir>` installs the pinned actionlint and shellcheck.
3. **After pushing**, let CI run everything else. Re-run a check locally only when CI reports it failing, starting from its failing test or cell.

A timeout in a loaded local run is not evidence of a regression. Rerun that file alone, and check the same test in CI before treating it as one.

## Continuous Integration

Validation runs before a change is published here: every Vitest project, the endpoint replays, SDK parity, the Python and Rust suites, the docs samples, the self-host artifacts and the gateway image. An export PR that changes the release version rehearses all four builds. After merge, a maintainer or authorized coding agent runs `node .github/release.mjs start VERSION` from the repository root. The command uses the local `gh` session to tag the merged export. The matching tag starts publication of the SDKs and gateway image. Ordinary exports do not publish packages. See `.github/AGENTS.md` for verification and retries. The npm packages publish with public access (`npmAccess` in `typescript/scripts/npm-release.mjs`).

## Upstream

The private repository exports this tree with a generated release manifest and stable version references. Only `.github/` is edited here. Nothing in the tree may reference a path outside it, because the export ships it alone: an import, package link, tsconfig reference or path dependency that leaves it is refused. The maintainers' checks also refuse a quoted catalogue model id in runtime source under `typescript/packages/`, a main-module guard that does not use `isInvokedAsMain`, and a test that reads the shipped catalogue without a reviewed allow row.

## Commit & Pull Request Guidelines

Use concise imperative subjects that say what changes, as `git log` shows ("Default Tokedex Compose to the published gateway image"). Keep each pull request to one cause, however many models, providers or SDKs it affects, and fill in the pull request template: Problem and Solution short enough to read in 30 seconds, Proof (Before/After screenshots for dashboard changes, a short recording for CLI output), and the commands you ran under Testing. Confirm CI passes.

## Development Credentials

Prefer credentials already exported into the process environment. Check only whether a required variable is set (`test -n "${OPENAI_API_KEY:-}"`); never print its value or dump the environment.

For authorized local live runs, export credentials for the providers under test. The required variables are listed in the gateway environment examples and provider documentation.

## Security & Configuration

Never commit API keys, credentials or realistic secrets; use obvious placeholders. Gitleaks scans every change before it is published, and the CLI's `prepublishOnly` scans its packed release. Report vulnerabilities as `SECURITY.md` describes. The gateway dashboard has real sign-in and per-person roles, but it is an administrative console: serve it over HTTPS with `TOKEDEX_PUBLIC_URL` set, restrict who can reach it, and do not expose it to untrusted networks.
