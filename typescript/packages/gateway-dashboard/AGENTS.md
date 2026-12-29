# Gateway Dashboard Guidelines

The gateway's web dashboard: a Next.js pages-router app in `frontend/`, built as a static export (`output: 'export'`, no Next server ships), which the gateway serves itself. `src/` is pure TypeScript compiled by `tsc` into `dist/`: the request builders (`src/client.ts`, no DOM and no fetch), the parsers and wire shapes the pages use, the manual's inventory (`src/documentation.ts`), and the Hono app the gateway mounts (`src/serve.ts`, exact paths and no fallback route). `src/runtime.ts` loads the export from `dist/assets/`, or serves a fallback page when it is missing.

## Code Review Rules

- Switch workspace, account or conversation while a read, stream or approval is pending. Complete the old request last, then fail a refresh. Flag stale data, secrets or actions that survive the switch, or an old review that can still authorize a write.
- Compare the least privileged user's visible options, preview, copied command and submitted request with what the gateway accepts. Check a partial edit preserves roles and settings outside the view. Try a model with more than one provider and an account missing an optional read permission.

## Build

From `typescript/`, `pnpm build:gateway-dashboard` runs `scripts/build.mjs`:
1. `tsc` over `src/` and the projects it references: `@tokedex/ports`, which owns the observability read-API DTOs, and that package's own references;
2. `scripts/build-documentation.mjs`, which renders the manual;
3. `next build`;
4. `scripts/write-assets.mjs`, which copies `frontend/out/` to `dist/assets/` and writes its manifest.

`pnpm build:refs` compiles only `src/`, enough for the gateway's types and the DTOs but not for anything that serves pages. The gateway's own build copies `dist/assets/` and fails without it.

- **Reuse.** The build skips work only when a fingerprint of every input (sources, including the observability DTOs in `../ports/src/observability-dto.ts`, scripts, manifests, the lockfile, the docs-site modules and manual pages it reads, the Node version and the build-relevant environment variables) and of every output byte matches `dist/.dashboard-build.json`; it then prints that the inputs and outputs are unchanged. A new kind of input must be added to the fingerprint.
- **The manual.** `src/documentation.ts` lists the docs-site pages embedded at `/docs/`: every `docs-website/content/gateway/` page except its index, plus `docs/embedding-gateway.md`. `build-documentation.mjs` renders them with the docs site's view syntax into `frontend/generated/documentation.json` and a search index. The build fails on markup outside its allowlist, a duplicate heading id, bad view markup, or a link or anchor that doesn't resolve. Every `DocumentationLink` and `docs: { slug, anchor }` in the frontend must name a bundled article and a heading that exists (`scripts/build-documentation.test.mjs`).
- **New page.** Add its route to the list in `scripts/write-assets.mjs` and its browser title to `src/asset-imports.test.ts`; the build refuses an export that lacks a listed route.

## Frontend Rules

- **Talking to the gateway.** The shell probes `GET /auth/v1/config`. With user management on, the dashboard uses a cookie session and sends `X-TOKEDEX-CSRF` on every non-GET request. Without it, the master key is kept in `sessionStorage` and sent as a bearer token; it is never part of the served assets. A 403 with `reauthentication_required` asks for step-up. Requests are built as `RequestSpec`s in `src/client.ts`. A session-only request is never offered as "Copy as curl".
- **Wire shapes.** `src/user-management/shared-dto.ts` holds the dashboard's view of the gateway's replies: types only, reading only the fields it uses, and tolerating additive fields. The gateway imports these vocabularies from this package, never the reverse. The observability read-API DTOs are the exception: `@tokedex/ports` owns them (`@tokedex/ports/observability-dto`), and `src/observability-dto.ts` only re-exports them for the pages and `src/client.ts`. `src/user-management/recorded-replies.json` records real gateway replies, and a gateway test fails when one drifts.
- **Roles.** Navigation entries declare what they require (`FOUNDATION_NAV` and `navFor` in `src/user-management/shared.ts`); pages gate actions with the helpers in `frontend/components/user-management/features.tsx` and `scope-guard.tsx`. A solo install never shows `SOLO_BANNED_WORDS` (role, approve, queue, SSO, scope, policy, membership), and the browser harness scans every reachable page for them.
- **CSP.** With user management on, the gateway serves the export under `script-src 'self'; style-src 'self'` with no `'unsafe-inline'`. No `style={…}` or `dangerouslySetInnerHTML` in components, and no inline script or style in the export; `src/export-csp.test.ts` scans both.
- **Edits.** A form filled from a read keeps its fields in `useDraft` (`frontend/components/user-management/use-draft.ts`), so a reply that lands late, or another card's save, never replaces what someone is typing. Give it a `key` for the record it edits, never for the values it holds.
- **Theme contrast.** `src/design-system.test.ts` checks `frontend/styles.css` against contrast floors of 4.5:1 for text and 3:1 for status marks.
- **Generated.** `src/example-models.generated.ts` comes from `pnpm export:docs-data`. The conformance vectors are typed against this package's DTOs and the observability DTOs in `@tokedex/ports`, so `pnpm export:conformance` may move them too.

## Tests

From `typescript/`, after `pnpm build:refs`:

```sh
pnpm exec vitest run packages/gateway-dashboard/src/<file>.test.ts [-t '<name regex>']
```

Vitest covers `src/**/*.test.ts`, `frontend/**/*.test.tsx` (rendered with `renderToStaticMarkup`, with no DOM environment) and `scripts/*.test.mjs`.

The browser suites are Playwright Test and need the full build. Run the one test you are changing and leave the suites to CI:

```sh
pnpm build:gateway-dashboard && pnpm build:refs
pnpm -C packages/gateway-dashboard exec playwright test test/<suite's file> -g '<title>'
```

- Each `test/browser*.test.mjs` is a suite, and its header says what it covers. Every test passes alone, in any order and beside any other (`--workers <n>`), because `test/node-test-context.mjs` gives each a fresh built gateway on a port of its own. `readOnlyTest` shares one gateway among a worker's tests, is much cheaper, and fails a test that changes something in it. A gateway refuses provider calls except for the playground's fake upstream. Never leave what a test needs to an earlier test: `seeded(test, seed)` starts each test from a copy of a gateway in which `seed` made the accounts, keys and workspaces.
- A browser test asks the page again until it answers (`await expect(…)`, `expect.poll`), and waits for what the page should show, or for `settled(page)` when nothing should. The `tokedex/steady-browser-tests` lint rule refuses one-off reads used as assertions, fixed waits, actions that are not awaited and state shared between tests.
- `TOKEDEX_TEST_STRESS=<number>` slows each page four times and holds its replies back for uneven times that the number and the test's title choose. A test that fails only under stress has usually found a page that breaks on a slow computer, so look there before you change the test. To check a new test, add `<file> -g '<title>' --repeat-each 10`. On a pull request that changes the dashboard or its browser tests, CI's `browser-stress` job does that for the tests you wrote or edited and for a sample of the others (`scripts/stress-changed-tests.mjs`).
- A failed run prints the command that runs each failed test again, and keeps its trace in `test-results/`.
- `TOKEDEX_TEST_CHROMIUM` names a Chromium binary, and `TOKEDEX_TEST_SCREENSHOTS` a directory for screenshots, which CI keeps after a failure. The config disables retries. Each action, navigation and expectation is limited to a minute, each test to two and each run to six, inside its CI job's cap, so a stuck test fails with its name.
- CI runs both the Vitest project and the Playwright suites.

`TOKEDEX_TEST_GATEWAY_IMAGE=<image> corepack pnpm --filter @tokedex/gateway-dashboard test:operations` exercises the backup and restore recipes against a built gateway image, as CI does. Set `TOKEDEX_TEST_MANUAL=1` as well to select the NGINX HTTPS recipe, which needs Docker with Linux host networking.

Follow the [coding agent policy](../../../AGENTS.md#coding-agent-compatibility) in setup prompts and proofs. Preserve client defaults wherever possible. Show which fidelity policy a setup selects and what it permits. When a change is needed, explain how to keep `strict` or opt into a supported approximation, and identify any features the user gives up. Keep the generated prompt, manual instructions and coding agent guide consistent. Test alternative configurations separately from the ordinary setup. Assert unsupported search as a refusal, keep it visible and verify the outgoing declaration on successful requests.

## Screenshots and Pull Requests

`node --import tsx packages/gateway-dashboard/scripts/docs-screenshots.mjs`, from `typescript/` after a full build, seeds a disposable gateway with a fake provider and retakes the docs site's `public/images/dashboard/` screenshots. Retake them after a change that shows in them.

A pull request that changes what the dashboard shows needs **Proof** under the template (`.github/pull_request_template.md`):
- a Before/After pair per changed screen, with the same route, viewport, theme and data;
- a video under 30 seconds and 10 MB for a flow.
